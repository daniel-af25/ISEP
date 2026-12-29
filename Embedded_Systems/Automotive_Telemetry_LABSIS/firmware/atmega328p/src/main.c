/*
 * LABSIS car telemetry board - ATmega328P at 16 MHz (Arduino Nano V3)
 *
 * What it does, five times per second: reads all sensors and sends one JSON line to the ESP8266,
 * which forwards it to Node-RED over MQTT.
 *
 *   Pin        Connected to
 *   ---------  ---------------------------------------------------------------
 *   D0 (RX)    NEO-6M GPS, NMEA sentences
 *   D1 (TX)    ESP8266 (JSON lines) and NEO-6M (configuration commands)
 *   D8 (PB0)   Trip pushbutton: short press = start recording, 2 s hold = stop
 *   D9 (PB1)   Heartbeat LED, 1 Hz
 *   D10 (PB2)  Cooling fan, PWM
 *   A0 (ADC0)  LM35 temperature sensor
 *   A1 (ADC1)  Battery voltage
 *   A4 / A5    I2C bus (SDA / SCL): MPU6050 (address 0x68) and BH1750 light sensor (address 0x23)
 *
 * How the program is organized:
 *   - Interrupts do the short, urgent work: 1 ms clock, one GPS byte in, one JSON byte out.
 *   - main() repeats three steps without ever waiting: gps_service(), the 5 ms sensor tick
 *     and report_service().
 *   - Calculations that do not touch the hardware are in telemetry_logic.h, so a PC can test them.
 */
#ifndef F_CPU
#define F_CPU 16000000UL // External crystal frequency on ATmega328P (16 MHz)
#endif

#include <avr/io.h>
#include <util/delay.h>
#include <avr/interrupt.h>
#include <avr/pgmspace.h>
#include <avr/wdt.h>
#include <util/twi.h>
#include <string.h>
#include <stdio.h>
#include <stdint.h>
#include <stdlib.h>
#include "telemetry_logic.h" // Checksum, speed conversion, report timing and JSON format (host-testable)

// ============================================================================
// SERIAL COMMUNICATION (UART0) AND BUFFER CONFIGURATION
// ============================================================================
#define BAUD 115200
// UBRR selects the UART speed (ATmega328P datasheet).
// Normal mode (U2X0 = 0): UBRR = F_CPU / (16 * baud) - 1 -> 103 (9600 bps)
#define BRC_9600 ((F_CPU / 16 / 9600) - 1)
// Double-speed mode (U2X0 = 1): UBRR = F_CPU / (8 * baud) - 1 -> 16 (~117647 bps, +2.12% error)
#define BRC ((F_CPU / 8 / BAUD) - 1)

#define RX_BUF_SIZE 256 // Must be a power of 2 (256 fits uint8_t bitmasking & (RX_BUF_SIZE - 1) atomically)
// TX_BUF_SIZE (one full JSON report) is defined in telemetry_logic.h

// ============================================================================
// SAMPLING, FILTERING, GPIO BUTTON/LED AND HARDWARE CONSTANTS
// ============================================================================
// Base IMU tick: one sample every 5 ms (about 40 samples between two 5 Hz reports)
#define IMU_TICK_MS 5

// MPU6050 supervision, in 5 ms ticks / failed reads
#define IMU_FAIL_LIMIT 5    // Consecutive failed reads (25 ms) before the registers are checked
#define IMU_CHECK_TICKS 200 // Periodic register check once per second
#define IMU_RETRY_TICKS 40  // 200 ms between setup attempts while the sensor does not answer

// D9 (PB1) 1 Hz atomic heartbeat LED & D8 (PB0) SPST-NC trip pushbutton timing
#define LED_HEARTBEAT_HALF_MS 500 // 500 ms ON / 500 ms OFF = exact 1.000 Hz
#define BTN_DEBOUNCE_TICKS 6      // 6 x 5 ms = 30 ms debounce window
#define BTN_LONG_PRESS_TICKS 400  // 400 x 5 ms = 2000 ms (2.0 s) hold to stop trip

// ADC management (LM35 vs Battery) to keep AREF reference voltage rock-steady
#define ADC_TEMP_TICK_DIV 5       // Read LM35 (ADC0) every 5 ticks = 25 ms (8 readings per 200 ms report)
#define BAT_READ_EVERY_REPORTS 25 // Read battery (ADC1) only every 25 reports = about 5 seconds
#define ADC_BAT_SAMPLES 8         // Number of battery samples averaged before switching back to 1.1V
#define AREF_SETTLE_TICKS 32      // 32 x 5 ms = 160 ms settle wait + dummy reads for AREF cap to discharge 5V -> 1.1V
#define BAT_OFFSET_MV 190         // Compensation for battery ESR / load voltage drop (190 mV)

// Safety timeout for I2C bus (prevents total lockup if vehicle vibration causes a loose wire)
#define TWI_TIMEOUT 2000
#define TWI_SDA PC4 // Arduino Nano A4
#define TWI_SCL PC5 // Arduino Nano A5

// BH1750 light sensor (cabin luminosity)
#define BH1750_ADDR 0x23            // I2C address with the ADDR pin low (0x5C when it is high)
#define BH1750_CONT_HIGH_RES 0x10   // Command: measure continuously, 1 lux resolution
#define LUX_READ_TICKS 40           // 40 x 5 ms = 200 ms (5 Hz); one measurement takes up to 180 ms

#define GPS_BB_CHUNK 8 // Bytes of a recovery command sent per loop pass (8 bytes = about 0.9 ms)

// ============================================================================
// MPU6050 INERTIAL SENSOR INTERNAL REGISTERS (I2C)
// ============================================================================
#define MPU6050_ADDR 0x68         // Default I2C address (AD0 pin tied to GND)
#define MPU6050_PWR_MGMT_1 0x6B   // Power management register (0x00 = wake up chip)
#define MPU6050_CONFIG 0x1A       // Internal Digital Low-Pass Filter (DLPF)
#define MPU6050_GYRO_CONFIG 0x1B  // Gyroscope full-scale range
#define MPU6050_ACCEL_CONFIG 0x1C // Accelerometer full-scale range
#define MPU6050_ACCEL_XOUT 0x3B   // First of 14 sequential registers (Accel XYZ, Temp, Gyro XYZ)

// Possible states of the ADC sampling state machine
typedef enum
{
  ADC_STATE_TEMP = 0,  // Normal state: ADC0 locked on Internal 1.1V reference (LM35)
  ADC_STATE_BAT = 1,   // Brief state (40 ms every 5 s): ADC1 on AVcc 5.0V (Battery)
  ADC_STATE_SETTLE = 2 // Settling state (160 ms): returns to 1.1V and discards reads until AREF settles
} ADC_State;

// ============================================================================
// GLOBAL VARIABLES SHARED WITH INTERRUPTS (volatile)
// ============================================================================
volatile char rx_ring[RX_BUF_SIZE];      // Circular GPS receive buffer
volatile uint8_t rx_head = 0;            // Write index (only RX ISR writes here)
volatile uint8_t rx_tail = 0;            // Read index (only main loop writes here)
volatile uint8_t flag_5ms = 0;           // Set every 5 ms by Timer0
volatile uint32_t sys_ms = 0;            // Milliseconds since boot, incremented by Timer0
volatile uint16_t gps_wait_ms = 0;       // Down-counter in ms for non-blocking hardware waits
volatile uint8_t flag_gps_wait_done = 0; // Signals completion of gps_wait_ms countdown

// Non-blocking UART transmit buffer (USART_UDRE ISR sends byte by byte in background)
static char tx_buf[TX_BUF_SIZE];
static volatile uint16_t tx_pos = 0;
static volatile uint16_t tx_len = 0;

// ============================================================================
// PROGRAM STATE (used only by the main loop, never by interrupts)
// ============================================================================
// Last data received from the GPS, kept as text because it goes straight into the JSON line
typedef struct
{
  char timestamp[28];         // Portugal local time, "-" until the GPS knows the date
  char status[2];             // "A" = valid fix, "V" = no fix
  char lat[16], ns[2];        // Latitude as sent by the GPS (ddmm.mmmmm) and hemisphere
  char lon[16], ew[2];        // Longitude (dddmm.mmmmm) and hemisphere
  char speed[SPEED_BUF_SIZE]; // km/h, empty = unknown
  char course[8];             // Heading in degrees
} GpsData;

static GpsData gps = {"-", "V", "0.0", "", "0.0", "", "", ""};
static uint8_t gps_seq = 0;      // Counts RMC sentences, so the receiver can tell a new fix from a repeated one
static uint8_t gps_seen = 0;     // At least one valid RMC since boot
static uint8_t gps_fresh = 0;    // Cleared when the GPS goes silent for GPS_LOST_MS
static uint8_t fix_pending = 0;  // A valid RMC that no report has carried yet
static uint32_t last_rmc_ms = 0; // Arrival time of the last valid RMC
static GpsRecovery gps_rec;      // Reconfigures a GPS that lost power on its own

static uint8_t trip_flag = 0; // 1 = recording requested, 0 = stopped
static uint8_t trip_seq = 0;  // Counts button commands, so the receiver notices each new one

static uint8_t lux_known = 0; // 1 = lux_raw holds a valid reading
static uint16_t lux_raw = 0;  // Last BH1750 reading (lux = raw / 1.2)

static uint8_t battery_life = 100; // Battery level in %

// ============================================================================
// UBX BINARY CONFIGURATION PACKETS FOR u-blox NEO-6M GPS MODULE
// Stored in Flash memory (PROGMEM) to save scarce SRAM (2 KB).
// Every packet has the same shape: B5 62 | class | id | length (2 bytes) | payload | checksum (2 bytes)
// ============================================================================

// Two idle bytes that let the GPS UART synchronize before the first real packet
static const uint8_t UBX_SYNC_FF[] PROGMEM = {0xFF, 0xFF};

// UBX-CFG-RATE: Sets 200 ms measurement period (5 Hz), 1 cycle per navigation solution, timeRef = 0 (UTC)
static const uint8_t UBX_5HZ[] PROGMEM = {
    0xB5, 0x62, // UBX sync chars
    0x06, 0x08, // Class: CFG (0x06), ID: RATE (0x08)
    0x06, 0x00, // Payload length: 6 bytes (little-endian)
    0xC8, 0x00, // measRate: 200 ms (0x00C8) -> 5 Hz
    0x01, 0x00, // navRate: 1 cycle
    0x00, 0x00, // timeRef: 0 (UTC time - broadest compatibility across u-blox 6 modules)
    0xDD, 0x68  // Fletcher-8 Checksum: CK_A, CK_B
};

// UBX-CFG-PRT: Configures NEO-6M UART1 to 115200 bps, 8N1, in: UBX+NMEA+RTCM, out: UBX+NMEA
static const uint8_t UBX_BAUD_115200[] PROGMEM = {
    0xB5, 0x62,             // Sync header
    0x06, 0x00,             // Class: CFG, ID: PRT
    0x14, 0x00,             // Length: 20 bytes
    0x01, 0x00, 0x00, 0x00, // PortID: 1 (UART1)
    0xD0, 0x08, 0x00, 0x00, // Mode: 8N1 (0x08D0)
    0x00, 0xC2, 0x01, 0x00, // Baudrate: 115200 (0x0001C200)
    0x07, 0x00,             // inProtoMask (UBX + NMEA + RTCM)
    0x03, 0x00,             // outProtoMask (UBX + NMEA)
    0x00, 0x00,             // Flags: 0
    0x00, 0x00,             // Reserved
    0xC0, 0x7E              // Checksum: CK_A, CK_B
};

// UBX-CFG-NAV5: Sets Dynamic Platform Model to 4 (Automotive) — optimizes GPS Kalman filter for vehicle dynamics
static const uint8_t UBX_AUTOMOTIVE[] PROGMEM = {
    0xB5, 0x62,             // Sync header
    0x06, 0x24,             // Class: CFG (0x06), ID: NAV5 (0x24)
    0x24, 0x00,             // Length: 36 bytes
    0x01, 0x00,             // Mask: 0x0001 (Apply dynamic model only)
    0x04,                   // dynModel: 4 (Automotive)
    0x00,                   // fixMode
    0x00, 0x00, 0x00, 0x00, // fixedAlt
    0x00, 0x00, 0x00, 0x00, // fixedAltVar
    0x00,                   // minElev
    0x00,                   // drLimit
    0x00, 0x00,             // pDop
    0x00, 0x00,             // tDop
    0x00, 0x00,             // pAcc
    0x00, 0x00,             // tAcc
    0x00,                   // staticHoldThresh
    0x00,                   // dgnssTimeout
    0x00, 0x00, 0x00, 0x00, // Reserved
    0x00, 0x00, 0x00, 0x00, // Reserved
    0x00, 0x00, 0x00, 0x00, // Reserved
    0x53, 0x70              // Checksum: CK_A, CK_B
};

// UBX-CFG-MSG: Disables unnecessary NMEA sentences (GGA, GLL, GSA, GSV, VTG), keeping only RMC active.
// Shrinks GPS burst from >400 bytes to ~70 bytes per fix, preventing rx_ring overflow.
static const uint8_t UBX_GGA_OFF[] PROGMEM = {0xB5, 0x62, 0x06, 0x01, 0x08, 0x00, 0xF0, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xFF, 0x23};
static const uint8_t UBX_GLL_OFF[] PROGMEM = {0xB5, 0x62, 0x06, 0x01, 0x08, 0x00, 0xF0, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x2A};
static const uint8_t UBX_GSA_OFF[] PROGMEM = {0xB5, 0x62, 0x06, 0x01, 0x08, 0x00, 0xF0, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x31};
static const uint8_t UBX_GSV_OFF[] PROGMEM = {0xB5, 0x62, 0x06, 0x01, 0x08, 0x00, 0xF0, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x02, 0x38};
static const uint8_t UBX_VTG_OFF[] PROGMEM = {0xB5, 0x62, 0x06, 0x01, 0x08, 0x00, 0xF0, 0x05, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 0x46};

// UBX-CFG-SBAS: Disables SBAS/EGNOS corrections so the NEO-6M CPU never throttles 5 Hz under high satellite load
static const uint8_t UBX_SBAS_OFF[] PROGMEM = {
    0xB5, 0x62, 0x06, 0x16, 0x08, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x24, 0x8A
};

// UBX-CFG-RXM: Forces Continuous / Max Performance mode (prevents Power Save Mode from dropping to 1 Hz)
static const uint8_t UBX_CONTINUOUS[] PROGMEM = {
    0xB5, 0x62, 0x06, 0x11, 0x02, 0x00,
    0x08, 0x00,
    0x21, 0x91
};

// UBX-CFG-CFG: Clears saved config in BBR/Flash/EEPROM so next cold boot resets to 9600 bps defaults
static const uint8_t UBX_CFG_CLEAR[] PROGMEM = {
    0xB5, 0x62, 0x06, 0x09, 0x0D, 0x00,
    0xFF, 0xFF, 0x00, 0x00, // clearMask: all sections
    0x00, 0x00, 0x00, 0x00, // saveMask: none
    0x00, 0x00, 0x00, 0x00, // loadMask: none (keep UART port up for ACK; next command sets 9600)
    0x17,                   // deviceMask: BBR + Flash + EEPROM + SPI Flash
    0x31, 0xB7              // Checksum: CK_A, CK_B
};

// UBX-CFG-PRT: Configures NEO-6M UART1 to 9600 bps, 8N1, in: UBX+NMEA+RTCM, out: UBX+NMEA
static const uint8_t UBX_BAUD_9600[] PROGMEM = {
    0xB5, 0x62,             // Sync header
    0x06, 0x00,             // Class: CFG, ID: PRT
    0x14, 0x00,             // Length: 20 bytes
    0x01, 0x00, 0x00, 0x00, // PortID: 1 (UART1)
    0xD0, 0x08, 0x00, 0x00, // Mode: 8N1 (0x08D0)
    0x80, 0x25, 0x00, 0x00, // Baudrate: 9600 (0x00002580)
    0x07, 0x00,             // inProtoMask (UBX + NMEA + RTCM)
    0x03, 0x00,             // outProtoMask (UBX + NMEA)
    0x00, 0x00,             // Flags: 0
    0x00, 0x00,             // Reserved
    0xA2, 0xB5              // Checksum: CK_A, CK_B
};

// ============================================================================
// IMU (MPU6050) DATA STRUCTURES
// ============================================================================
typedef struct
{
  int16_t ax, ay, az; // Averaged acceleration in mg (e.g. 1000 = 1.000 G)
  int32_t gx, gy, gz; // Averaged angular rate in (deg/s) * 100 (e.g. 1146 = 11.46 deg/s)
  int32_t temp_x10;   // Internal chip temperature in °C * 10 (e.g. 246 = 24.6 °C)
  uint8_t n;              // Valid samples in the last report interval (0 = no new data, averages are old)
} MPU6050_SI_Data;

typedef struct
{
  int16_t ax, ay, az, temp, gx, gy, gz; // Single raw sample (LSB) already remapped to vehicle axes
} MPU6050_Raw;

typedef struct
{
  int32_t ax, ay, az, temp, gx, gy, gz; // Running sums of raw samples over one report interval
  uint8_t n;                            // Actual count of valid samples accumulated
} MPU6050_Accum;

// ============================================================================
// WATCHDOG: OFF AS EARLY AS POSSIBLE AT BOOT
// ============================================================================
// After a watchdog reset the ATmega328P keeps the watchdog running with the shortest timeout (16 ms),
// which would reset the board again during setup. Clearing MCUSR (WDRF) is required before disabling it.
void wdt_off_at_boot(void) __attribute__((naked, used, section(".init3")));
void wdt_off_at_boot(void)
{
  MCUSR = 0;
  wdt_disable();
}

// ============================================================================
// INTERRUPT SERVICE ROUTINES (ISRs)
// ============================================================================

// Timer0 Compare Match A ISR: fires every 1.000 ms
ISR(TIMER0_COMPA_vect)
{
  static uint16_t led_ms = 0;
  static uint8_t ms = 0;

  sys_ms++; // Time base for report timing and GPS age

  // 1. Hardware-atomic 1.000 Hz LED heartbeat on D9 (PB1): writing 1 to PINB toggles PB1 in 1 cycle
  if (++led_ms >= LED_HEARTBEAT_HALF_MS)
  {
    led_ms = 0;
    PINB = (1 << PB1);
  }

  // 2. Auxiliary countdown timer used by wait_ms_timer() during GPS startup
  if (gps_wait_ms > 0)
  {
    if (--gps_wait_ms == 0)
    {
      flag_gps_wait_done = 1; // Atomic 1-byte flag signaling wait completion
    }
  }

  // 3. Tick divider for IMU/Button (5 ms)
  if (++ms >= IMU_TICK_MS)
  {
    ms = 0;
    flag_5ms = 1;
  }
}

// UART RX ISR: stores every incoming GPS byte without blocking the main loop
ISR(USART_RX_vect)
{
  char data = UDR0;
  uint8_t next = (rx_head + 1) & (RX_BUF_SIZE - 1);
  if (next != rx_tail) // Guard against ring buffer overflow
  {
    rx_ring[rx_head] = data;
    rx_head = next;
  }
}

// UART Data Register Empty ISR: transmits next byte from tx_buf in the background
ISR(USART_UDRE_vect)
{
  UDR0 = tx_buf[tx_pos++];
  UCSR0A = (UCSR0A & (1 << U2X0)) | (1 << TXC0); // Clear TXC0: it is set again once this byte has left
  if (tx_pos >= tx_len)
  {
    UCSR0B &= ~(1 << UDRIE0); // Last byte loaded; disable interrupt until next JSON report
  }
}

// ============================================================================
// GPIO, TIMING AND PWM
// ============================================================================

// Configures D9 (PB1) LED output and D8 (PB0) SPST-NC pushbutton input (external 10k pull-up to 5V)
void gpio_init(void)
{
  DDRB |= (1 << PB1);   // D9 as output (1 Hz heartbeat LED)
  PORTB &= ~(1 << PB1); // Start LED OFF
  DDRB &= ~(1 << PB0);  // D8 as input (SPST-NC trip pushbutton)
  PORTB &= ~(1 << PB0); // Disable internal pull-up (external 10k pull-up + 100nF cap installed)
}

// Configures Timer0 in CTC mode to generate 1 interrupt every exact 1.000 ms
void timer0_init_1ms(void)
{
  TCCR0A = (1 << WGM01);              // CTC mode (Clear Timer on Compare Match)
  TCCR0B = (1 << CS01) | (1 << CS00); // Prescaler = 64 -> timer clock = 16 MHz / 64 = 250 kHz (4 us/tick)
  OCR0A = 249;                        // 250 ticks * 4 us = 1 ms (counts 0..249)
  TIMSK0 = (1 << OCIE0A);             // Enable OCR0A Compare Match interrupt
}

// Starts the countdown that Timer0 decrements; flag_gps_wait_done becomes 1 when it ends
static void wait_start(uint16_t ms)
{
  cli(); // The interrupt must not see a half-written 16-bit value
  flag_gps_wait_done = 0;
  gps_wait_ms = ms;
  sei();
}

// Waits 'ms' milliseconds (used only at boot)
void wait_ms_timer(uint16_t ms)
{
  if (ms == 0)
    return;
  wait_start(ms);
  while (!flag_gps_wait_done)
    ; // Timer0 is counting in the background
}

// Milliseconds since boot. Interrupts are off while the 4 bytes are copied, so they always match
static uint32_t now_ms(void)
{
  cli();
  uint32_t t = sys_ms;
  sei();
  return t;
}

// Configures Timer1 on pin D10 (PB2) for fan PWM control (10-bit Fast PWM, ~61 Hz)
void pwm_init(void)
{
  DDRB |= (1 << PB2);                                   // Set PB2 (Arduino Nano D10) as output
  TCCR1A = (1 << COM1B1) | (1 << WGM11) | (1 << WGM10); // Non-inverting output on OC1B, Mode 7 (10-bit Fast PWM)
  TCCR1B = (1 << CS12) | (1 << WGM12);                  // Prescaler = 256 -> 16 MHz / (256 * 1024) = 61 Hz
  OCR1B = 0;                                            // Fan initially OFF (0% duty cycle)
}

// ============================================================================
// UART: GPS IN, ESP8266 AND GPS COMMANDS OUT
// ============================================================================

// Sets the UART speed, 8N1 frame, receiver with interrupt and transmitter
static void uart_config(uint16_t ubrr, uint8_t double_speed)
{
  cli();
  UBRR0H = (uint8_t)(ubrr >> 8);
  UBRR0L = (uint8_t)ubrr;
  UCSR0A = double_speed ? (1 << U2X0) : 0;
  UCSR0B = (1 << RXEN0) | (1 << TXEN0) | (1 << RXCIE0); // UDRIE0 stays off until there is a report to send
  UCSR0C = (1 << UCSZ01) | (1 << UCSZ00);               // 8 data bits, no parity, 1 stop bit
  sei();
}

// Normal operation speed
void uart_init_115200(void)
{
  uart_config(BRC, 1);
}

// Speed of a GPS that has just been powered on (factory default)
void uart_init_9600(void)
{
  uart_config(BRC_9600, 0);
}

// Returns non-zero while the interrupt is still sending the last report
static uint8_t uart_tx_busy(void)
{
  return (UCSR0B & (1 << UDRIE0)) != 0;
}

// Sends the first 'len' bytes of tx_buf in the background, one byte per interrupt
static void uart_tx_start(uint16_t len)
{
  tx_len = len;
  tx_pos = 0;
  UCSR0B |= (1 << UDRIE0);
}

// Blocking 1-byte transmit (used only during startup, before the 5 Hz reports)
void uart_transmit(char data)
{
  while (!(UCSR0A & (1 << UDRE0)))
    ; // Wait until hardware transmit buffer is empty
  UDR0 = data;
}

// Blocking print of a constant Flash string (PSTR) without consuming SRAM
void uart_print_P(const char *str_P)
{
  while (uart_tx_busy())
    ;
  char c;
  while ((c = pgm_read_byte(str_P++)) != '\0')
  {
    uart_transmit(c);
  }
}

// Discards everything received so far
static void uart_rx_flush(void)
{
  cli();
  rx_head = 0;
  rx_tail = 0;
  sei();
}

// Cycle-accurate software TX on PD1 at 115108 bps (139 cycles/bit @ 16 MHz, -0.08% error)
// Used to talk to a GPS that is already at 115200 bps: the hardware UART can only make 117647 bps, and
// that 2.12% error is too much for the GPS receiver. Written in assembly because every instruction
// has a known duration, so each bit lasts exactly 139 cycles. Interrupts are off during the byte.
static void bb_tx_byte_115200(uint8_t b)
{
  uint8_t port_hi = PORTD | (1 << PD1);
  uint8_t port_lo = PORTD & (uint8_t)~(1 << PD1);
  uint8_t cnt = 8;
  uint8_t sreg = SREG;
  cli();
  __asm__ __volatile__(
      "out %[port], %[lo] \n\t" // Start bit (0)
      "ldi r18, 44        \n\t"
      "1: dec r18         \n\t"
      "brne 1b            \n\t"
      "rjmp .+0           \n\t"
      "2:                 \n\t"
      "mov r19, %[lo]     \n\t"
      "ror %[val]         \n\t"
      "brcc 3f            \n\t"
      "mov r19, %[hi]     \n\t"
      "3:                 \n\t"
      "out %[port], r19   \n\t" // Data bit (LSB first), 139 cycles/bit
      "ldi r18, 43        \n\t"
      "4: dec r18         \n\t"
      "brne 4b            \n\t"
      "rjmp .+0           \n\t"
      "dec %[cnt]         \n\t"
      "brne 2b            \n\t"
      "rjmp .+0           \n\t"
      "rjmp .+0           \n\t"
      "nop                \n\t"
      "out %[port], %[hi] \n\t" // Stop bit (1) at 139 cycles
      "ldi r18, 44        \n\t"
      "5: dec r18         \n\t"
      "brne 5b            \n\t"
      : [val] "+r"(b), [cnt] "+r"(cnt)
      : [port] "I"(_SFR_IO_ADDR(PORTD)), [lo] "r"(port_lo), [hi] "r"(port_hi)
      : "r18", "r19", "cc", "memory");
  SREG = sreg;
}

// Sends a UBX packet from Flash to the GPS.
// use_exact_bb = 0: hardware UART at its current speed; 1: exact 115200 bps made in software
static void send_ubx_bytes(const uint8_t *data, size_t len, uint8_t use_exact_bb)
{
  if (!use_exact_bb)
  {
    for (size_t i = 0; i < len; i++)
      uart_transmit(pgm_read_byte(&data[i]));
    return;
  }

  while (!(UCSR0A & (1 << UDRE0)))
    ;             // Wait for the hardware UART to take its last byte...
  _delay_us(100); // ...and to finish sending it

  PORTD |= (1 << PD1); // Idle level of a serial line is high
  DDRD |= (1 << PD1);
  UCSR0B &= ~(1 << TXEN0); // Take pin D1 away from the hardware UART
  for (size_t i = 0; i < len; i++)
  {
    bb_tx_byte_115200(pgm_read_byte(&data[i]));
    _delay_us(15); // Short pause so the GPS resynchronizes on every byte
  }
  UCSR0B |= (1 << TXEN0); // Give the pin back
}

// Returns non-zero if unread bytes are waiting in the GPS circular buffer
uint8_t uart_available(void)
{
  return (rx_head != rx_tail);
}

// Pops 1 byte from the circular receive buffer
char uart_receive(void)
{
  char data = rx_ring[rx_tail];
  rx_tail = (rx_tail + 1) & (RX_BUF_SIZE - 1);
  return data;
}

// ============================================================================
// I2C (TWI) BUS, SHARED BY THE MPU6050 AND THE BH1750
// ============================================================================
// Every step has a time limit and checks the status register, so a loose wire can never stop the program.

// Starts the I2C hardware at 400 kHz (both sensors support this speed)
void TWI_Init(void)
{
  TWSR = 0x00;        // I2C prescaler = 1
  TWBR = 12;          // SCL = 16 MHz / (16 + 2 * 12 * 1) = 400 kHz (Fast Mode)
  TWCR = (1 << TWEN); // Enable TWI hardware
}

// Frees the bus if the slave is holding SDA low (e.g. a reset in the middle of a read), then restarts TWI.
// The pins are driven open-drain: DDR = 1 pulls the line low, DDR = 0 releases it to the pull-ups.
void TWI_Recover(void)
{
  TWCR = 0; // Disconnect the TWI hardware from PC4/PC5
  PORTC &= (uint8_t)~((1 << TWI_SDA) | (1 << TWI_SCL));
  DDRC &= (uint8_t)~((1 << TWI_SDA) | (1 << TWI_SCL));
  _delay_us(5);

  // Up to 9 SCL pulses let the slave finish the byte it is sending and release SDA
  for (uint8_t i = 0; i < 9 && !(PINC & (1 << TWI_SDA)); i++)
  {
    DDRC |= (1 << TWI_SCL);
    _delay_us(5);
    DDRC &= (uint8_t)~(1 << TWI_SCL);
    _delay_us(5);
  }

  // STOP condition: SDA goes from low to high while SCL is high
  DDRC |= (1 << TWI_SCL);
  _delay_us(5);
  DDRC |= (1 << TWI_SDA);
  _delay_us(5);
  DDRC &= (uint8_t)~(1 << TWI_SCL);
  _delay_us(5);
  DDRC &= (uint8_t)~(1 << TWI_SDA);
  _delay_us(5);

  TWCR = (1 << TWEN); // TWBR and TWSR keep their values
}

// Runs one TWI hardware operation and waits for TWINT; returns 0 on timeout
static uint8_t TWI_Run(uint8_t control)
{
  uint16_t timeout = TWI_TIMEOUT;
  TWCR = control | (1 << TWINT) | (1 << TWEN);
  while (!(TWCR & (1 << TWINT)))
  {
    if (--timeout == 0)
      return 0;
  }
  return 1;
}

// Sends START condition; returns 1 on success or 0 on timeout/error
uint8_t TWI_Start(void)
{
  if (!TWI_Run(1 << TWSTA))
    return 0;
  uint8_t status = TW_STATUS;
  return (status == TW_START || status == TW_REP_START);
}

// Sends the STOP condition, which releases the bus
void TWI_Stop(void)
{
  uint16_t timeout = TWI_TIMEOUT;
  TWCR = (1 << TWINT) | (1 << TWSTO) | (1 << TWEN);
  while (TWCR & (1 << TWSTO))
  {
    if (--timeout == 0)
    {
      TWCR = 0; // Bus stuck: reset the peripheral
      TWCR = (1 << TWEN);
      return;
    }
  }
}

// Sends one byte; succeeds only if the status matches the expected ACK (SLA+W, data or SLA+R)
uint8_t TWI_Write(uint8_t data, uint8_t ack_status)
{
  TWDR = data;
  return TWI_Run(0) && (TW_STATUS == ack_status);
}

// Reads one byte and answers ACK: "send me the next one". Returns 0 on failure
uint8_t TWI_Read_ACK(uint8_t *out)
{
  if (!TWI_Run(1 << TWEA) || TW_STATUS != TW_MR_DATA_ACK)
    return 0;
  *out = TWDR;
  return 1;
}

// Reads the last byte and answers NACK: "that was all". Returns 0 on failure
uint8_t TWI_Read_NACK(uint8_t *out)
{
  if (!TWI_Run(0) || TW_STATUS != TW_MR_DATA_NACK)
    return 0;
  *out = TWDR;
  return 1;
}

// Ends a failed transaction and leaves the bus usable; always returns 0
static uint8_t TWI_Abort(void)
{
  TWI_Stop();
  TWI_Recover();
  return 0;
}

// Addresses a sensor and reads 'len' bytes from it; returns 1 only if the whole transfer was correct
static uint8_t TWI_Read_Bytes(uint8_t address, uint8_t *buf, uint8_t len)
{
  if (!TWI_Start() || !TWI_Write((uint8_t)(address << 1) | 1, TW_MR_SLA_ACK)) // Bit 0 = 1: read
    return TWI_Abort();

  for (uint8_t i = 0; i < len; i++)
  {
    uint8_t is_last = (i == len - 1);
    uint8_t ok = is_last ? TWI_Read_NACK(&buf[i]) : TWI_Read_ACK(&buf[i]);
    if (!ok)
      return TWI_Abort();
  }
  TWI_Stop();
  return 1;
}

// ============================================================================
// MPU6050 ACCELEROMETER AND GYROSCOPE
// ============================================================================

// Writes one MPU6050 register; returns 1 only if every byte was acknowledged
static uint8_t MPU6050_Write_Reg(uint8_t reg, uint8_t value)
{
  if (!TWI_Start() ||
      !TWI_Write((MPU6050_ADDR << 1) | 0, TW_MT_SLA_ACK) || // Bit 0 = 0: write
      !TWI_Write(reg, TW_MT_DATA_ACK) ||
      !TWI_Write(value, TW_MT_DATA_ACK))
    return TWI_Abort();
  TWI_Stop();
  return 1;
}

// Reads 'len' consecutive MPU6050 registers: first tells the sensor where to start, then reads
static uint8_t MPU6050_Read_Regs(uint8_t reg, uint8_t *buf, uint8_t len)
{
  if (!TWI_Start() ||
      !TWI_Write((MPU6050_ADDR << 1) | 0, TW_MT_SLA_ACK) ||
      !TWI_Write(reg, TW_MT_DATA_ACK))
    return TWI_Abort();
  return TWI_Read_Bytes(MPU6050_ADDR, buf, len); // Its START is a "repeated start": the bus is not released
}

// MPU6050 setup sequence: wake up, 20 Hz anti-aliasing DLPF, +-8g and +-1000 deg/s scales.
// Each wait has one spare tick, so the real pause is never shorter than (wait - 1) * 5 ms.
typedef struct
{
  uint8_t reg;
  uint8_t value;
  uint8_t wait_ticks;
} MPU6050_CfgStep;

static const MPU6050_CfgStep mpu_cfg[] PROGMEM = {
    {MPU6050_PWR_MGMT_1, 0x00, 3},    // Wake up MPU6050
    {MPU6050_CONFIG, 0x04, 3},        // DLPF_CFG = 4 (~21 Hz Accel / 20 Hz Gyro), rejects engine/road vibration
    {MPU6050_ACCEL_CONFIG, 0x10, 3},  // +-8g (sensitivity = 4096 LSB/g)
    {MPU6050_GYRO_CONFIG, 0x10, 21},  // +-1000 deg/s (32.8 LSB/(deg/s)), then 100 ms for the gyro to settle
};

#define MPU_CFG_STEPS ((uint8_t)(sizeof(mpu_cfg) / sizeof(mpu_cfg[0])))
#define MPU_STEP_VERIFY MPU_CFG_STEPS    // Read the registers back before using samples
#define MPU_STEP_RUN (MPU_CFG_STEPS + 1) // Normal sampling

#define MPU_CFG_OK 0
#define MPU_CFG_WRONG 1     // The sensor answers but is not configured (e.g. it was reset)
#define MPU_CFG_NO_ANSWER 2 // I2C failure

// The driver is a small state machine that advances one step per 5 ms tick:
//   steps 0..3 write the setup table -> VERIFY reads it back -> RUN takes samples
// Any failure goes back to step 0, so a sensor that lost power is configured again by itself.
static uint8_t mpu_step = MPU_STEP_VERIFY; // MPU6050_Init() has already written the table at boot
static uint8_t mpu_wait = 0;               // Ticks left before the next step
static uint8_t mpu_fails = 0;              // Consecutive failed reads
static uint8_t mpu_check_ticks = 0;        // Ticks since the last register check

// Compares PWR_MGMT_1, CONFIG, GYRO_CONFIG and ACCEL_CONFIG with the configured values
static uint8_t MPU6050_Check_Config(void)
{
  uint8_t pwr;
  uint8_t cfg[3]; // 0x1A CONFIG, 0x1B GYRO_CONFIG, 0x1C ACCEL_CONFIG
  if (!MPU6050_Read_Regs(MPU6050_PWR_MGMT_1, &pwr, 1) || !MPU6050_Read_Regs(MPU6050_CONFIG, cfg, 3))
    return MPU_CFG_NO_ANSWER;
  if (pwr != 0x00 || cfg[0] != 0x04 || cfg[1] != 0x10 || cfg[2] != 0x10)
    return MPU_CFG_WRONG;
  return MPU_CFG_OK;
}

// Blocking setup, used only at boot
void MPU6050_Init(void)
{
  for (uint8_t i = 0; i < MPU_CFG_STEPS; i++)
  {
    MPU6050_Write_Reg(pgm_read_byte(&mpu_cfg[i].reg), pgm_read_byte(&mpu_cfg[i].value));
    wait_ms_timer((uint16_t)pgm_read_byte(&mpu_cfg[i].wait_ticks) * IMU_TICK_MS);
  }
}

// Restarts the setup state machine; samples are not used until the registers read back correctly
static void MPU6050_Restart(uint8_t wait_ticks)
{
  mpu_step = 0;
  mpu_wait = wait_ticks;
  mpu_fails = 0;
  mpu_check_ticks = 0;
}

// Burst-reads 14 bytes from MPU6050 and remaps sensor axes to the vehicle coordinate frame.
// Returns 1 on a valid sample, or 0 on any I2C error (the bus is recovered) or if the sensor is asleep.
uint8_t MPU6050_Read_Raw(MPU6050_Raw *out)
{
  uint8_t buf[14];
  if (!MPU6050_Read_Regs(MPU6050_ACCEL_XOUT, buf, sizeof(buf)))
    return 0;

  // Reconstruct signed 16-bit Big-Endian integers
  int16_t raw_ax   = (int16_t)((buf[0]  << 8) | buf[1]);
  int16_t raw_ay   = (int16_t)((buf[2]  << 8) | buf[3]);
  int16_t raw_az   = (int16_t)((buf[4]  << 8) | buf[5]);
  int16_t raw_temp = (int16_t)((buf[6]  << 8) | buf[7]);
  int16_t raw_gx   = (int16_t)((buf[8]  << 8) | buf[9]);
  int16_t raw_gy   = (int16_t)((buf[10] << 8) | buf[11]);
  int16_t raw_gz   = (int16_t)((buf[12] << 8) | buf[13]);

  // Gravity makes exactly 0 on all three axes impossible: the sensor was reset and is in sleep mode
  if ((raw_ax | raw_ay | raw_az) == 0)
    return 0;

  // A data wire that opens or shorts during the burst still gives a valid TWSR status (the master
  // generates the ACK), so reject a sample whose last 8 bytes are all 0xFF or all 0x00
  if ((raw_temp & raw_gx & raw_gy & raw_gz) == -1 || (raw_temp | raw_gx | raw_gy | raw_gz) == 0)
    return 0;

  // Vertical board mount in vehicle (right-hand rule, verified on road against GPS):
  // X_car = +Y_sensor (Lateral, +Right), Y_car = +Z_sensor (Longitudinal, +Forward), Z_car = +X_sensor (Vertical, +Up)
  out->ax = raw_ay;
  out->ay = raw_az;
  out->az = raw_ax;
  out->gx = raw_gy;
  out->gy = raw_gz;
  out->gz = raw_gx;
  out->temp = raw_temp;
  return 1;
}

// Accumulates one 5 ms raw sample into 32-bit running sums (avoids premature rounding loss)
// Returns 0 if the sensor gave no valid sample.
uint8_t MPU6050_Accumulate(MPU6050_Accum *acc)
{
  MPU6050_Raw r;
  if (!MPU6050_Read_Raw(&r))
    return 0; // I2C failure: skip this sample instead of adding garbage

  if (acc->n == 255)
    return 1; // Keeps sums safely within int32_t even if a report is delayed

  acc->ax += r.ax;
  acc->ay += r.ay;
  acc->az += r.az;
  acc->gx += r.gx;
  acc->gy += r.gy;
  acc->gz += r.gz;
  acc->temp += r.temp;
  acc->n++;
  return 1;
}

// Call once per 5 ms tick: takes one sample, or advances the non-blocking setup by one step
void MPU6050_Service(MPU6050_Accum *acc)
{
  // Still waiting for the sensor to settle after the previous step
  if (mpu_wait > 0)
  {
    mpu_wait--;
    return;
  }

  // Setup: write one register of the table
  if (mpu_step < MPU_CFG_STEPS)
  {
    if (!MPU6050_Write_Reg(pgm_read_byte(&mpu_cfg[mpu_step].reg), pgm_read_byte(&mpu_cfg[mpu_step].value)))
    {
      MPU6050_Restart(IMU_RETRY_TICKS);
      return;
    }
    mpu_wait = pgm_read_byte(&mpu_cfg[mpu_step].wait_ticks);
    mpu_step++;
    return;
  }

  // Setup finished: use the sensor only if the registers read back correctly
  if (mpu_step == MPU_STEP_VERIFY)
  {
    if (MPU6050_Check_Config() == MPU_CFG_OK)
      mpu_step = MPU_STEP_RUN;
    else
      MPU6050_Restart(IMU_RETRY_TICKS);
    return;
  }

  // Normal sampling
  if (MPU6050_Accumulate(acc))
    mpu_fails = 0;
  else if (mpu_fails < IMU_FAIL_LIMIT)
    mpu_fails++;

  // Once per second, or after several failed reads, check that the sensor is still configured
  if (++mpu_check_ticks >= IMU_CHECK_TICKS || mpu_fails >= IMU_FAIL_LIMIT)
  {
    mpu_check_ticks = 0;
    uint8_t result = MPU6050_Check_Config();
    // A single I2C glitch during the periodic check is not enough to restart the setup
    if (result == MPU_CFG_WRONG)
    {
      memset(acc, 0, sizeof(*acc)); // Samples of this interval may have the wrong scale
      MPU6050_Restart(0);
    }
    else if (result == MPU_CFG_NO_ANSWER && mpu_fails >= IMU_FAIL_LIMIT)
      MPU6050_Restart(0);
    else
      mpu_fails = 0;
  }
}

// Integer division rounded to the nearest value (normal C division just cuts the decimals)
static int32_t round_div(int32_t value, int32_t divisor)
{
  if (value >= 0)
    return (value + divisor / 2) / divisor;
  return -((-value + divisor / 2) / divisor);
}

// Average of n raw samples converted to real units: (sum / n) * (num / den), without floating point
static int32_t scale_avg(int32_t sum, uint8_t n, int32_t num, int32_t den)
{
  return round_div(sum * num, den * (int32_t)n);
}

// Converts the interval sums to real units, using the actual number of collected samples
void MPU6050_Average_SI(const MPU6050_Accum *acc, MPU6050_SI_Data *out)
{
  uint8_t n = acc->n;
  out->n = n;
  if (n == 0)
    return; // No new samples: keep the previous averages

  // Acceleration: 4096 LSB/g -> mg = raw * 1000 / 4096 = raw * 125 / 512
  out->ax = (int16_t)scale_avg(acc->ax, n, 125, 512);
  out->ay = (int16_t)scale_avg(acc->ay, n, 125, 512);
  out->az = (int16_t)scale_avg(acc->az, n, 125, 512);

  // Gyroscope: 32.8 LSB/(deg/s) -> (deg/s) * 100 = raw * 100 / 32.8 = raw * 125 / 41
  out->gx = scale_avg(acc->gx, n, 125, 41);
  out->gy = scale_avg(acc->gy, n, 125, 41);
  out->gz = scale_avg(acc->gz, n, 125, 41);

  // MPU6050 internal silicon die temperature (datasheet): T(C) = raw / 340 + 36.53 -> T*10 = raw/34 + 365
  out->temp_x10 = scale_avg(acc->temp, n, 1, 34) + 365;
}

// ============================================================================
// BH1750 LIGHT SENSOR (CABIN LUMINOSITY)
// ============================================================================

// Tells the sensor to measure continuously; returns 1 if it answered
static uint8_t BH1750_Start(void)
{
  if (!TWI_Start() ||
      !TWI_Write((BH1750_ADDR << 1) | 0, TW_MT_SLA_ACK) ||
      !TWI_Write(BH1750_CONT_HIGH_RES, TW_MT_DATA_ACK))
    return TWI_Abort();
  TWI_Stop();
  return 1;
}

// Call once per 5 ms tick. Every 200 ms it reads the finished measurement and starts the next one.
// It never waits for the sensor. Sending the start command every time also means that a sensor that
// was unplugged or lost power works again by itself.
static void BH1750_Service(void)
{
  static uint8_t ticks = 0;
  static uint8_t started = 0; // The last start command was accepted

  if (++ticks < LUX_READ_TICKS)
    return;
  ticks = 0;

  uint8_t buf[2];
  lux_known = started && TWI_Read_Bytes(BH1750_ADDR, buf, 2);
  if (lux_known)
    lux_raw = ((uint16_t)buf[0] << 8) | buf[1]; // High byte comes first
  started = BH1750_Start();
}

// ============================================================================
// ANALOG-TO-DIGITAL CONVERTER (ADC) AND BATTERY
// ============================================================================

// Initializes ADC with 125 kHz clock (16 MHz / 128) and locks onto Internal 1.1V ref (ADC0)
void adc_init(void)
{
  ADMUX = (1 << REFS1) | (1 << REFS0);                              // Channel ADC0, Internal 1.1V Reference
  ADCSRA = (1 << ADEN) | (1 << ADPS2) | (1 << ADPS1) | (1 << ADPS0); // Enable ADC, Prescaler = 128 (125 kHz)
  ADCSRA |= (1 << ADSC);                                            // First dummy conversion (discarded by hardware)
  while (ADCSRA & (1 << ADSC))
    ;
}

// Performs a single 10-bit conversion (~104 us) on the currently selected ADMUX channel/reference
uint16_t adc_read(void)
{
  ADCSRA |= (1 << ADSC);
  while (ADCSRA & (1 << ADSC))
    ;
  return ADC;
}

// Maps ADC1 average (AVcc = 5000 mV ref) to 4 Li-Ion battery levels (25, 50, 75, 100%)
uint8_t get_battery_level(uint16_t adc_avg_bat)
{
  // Add 190 mV to compensate for internal ESR / load voltage drop
  uint16_t bat_mv = (uint16_t)(((uint32_t)adc_avg_bat * 5000UL + 512UL) / 1024UL) + BAT_OFFSET_MV;

  if (bat_mv < 3300)
    return 25;  // < 3.30V
  else if (bat_mv < 3600)
    return 50;  // 3.30V - 3.59V
  else if (bat_mv < 3900)
    return 75;  // 3.60V - 3.89V
  else
    return 100; // >= 3.90V
}

// The two analog inputs need different voltage references: 1.1 V for the LM35, 5 V for the battery.
// The reference pin has a capacitor, so after a battery reading it takes a while to fall back to 1.1 V.
// The state machine is: TEMP (normal) -> BAT (40 ms, every 5 s) -> SETTLE (160 ms) -> TEMP
static uint8_t adc_state = ADC_STATE_TEMP;
static uint8_t adc_ticks = 0;
static uint32_t lm35_sum = 0; // LM35 readings since the last report
static uint8_t lm35_count = 0;
static uint16_t bat_sum = 0; // At most 8 x 1023, fits 16 bits
static uint8_t bat_count = 0;

// Switches to the battery input; called every 25 reports
static void battery_start(void)
{
  ADMUX = (1 << REFS0) | (1 << MUX0); // ADC1 with the 5 V reference
  (void)adc_read();                   // The first conversion after a switch is not reliable
  bat_sum = 0;
  bat_count = 0;
  adc_state = ADC_STATE_BAT;
}

// Call once per 5 ms tick: takes at most one analog reading
static void adc_service(void)
{
  switch (adc_state)
  {
  case ADC_STATE_TEMP: // One LM35 reading every 25 ms
    if (++adc_ticks >= ADC_TEMP_TICK_DIV)
    {
      adc_ticks = 0;
      lm35_sum += adc_read();
      lm35_count++;
    }
    break;

  case ADC_STATE_BAT: // 8 battery readings, then back to the LM35 input
    bat_sum += adc_read();
    if (++bat_count >= ADC_BAT_SAMPLES)
    {
      battery_life = get_battery_level(bat_sum / bat_count);
      ADMUX = (1 << REFS1) | (1 << REFS0); // ADC0 with the internal 1.1 V reference
      (void)adc_read();
      adc_ticks = 0;
      adc_state = ADC_STATE_SETTLE;
    }
    break;

  default: // ADC_STATE_SETTLE: readings are thrown away until the reference is stable
    (void)adc_read();
    if (++adc_ticks >= AREF_SETTLE_TICKS)
    {
      lm35_sum = 0;
      lm35_count = 0;
      adc_ticks = 0;
      adc_state = ADC_STATE_TEMP;
    }
    break;
  }
}

// Board temperature in tenths of a degree (254 = 25.4 C); call once per report.
// Mean of the LM35 and the MPU6050 internal sensor, smoothed so that the display does not jump.
static int16_t temperature_update(const MPU6050_SI_Data *imu)
{
  static int32_t lm35_x100 = 0; // Last LM35 temperature in hundredths of a degree
  static uint8_t has_lm35 = 0;
  static int32_t filter_x16 = 0; // Filtered temperature x 16 (the extra digits avoid rounding errors)
  static uint8_t filter_ready = 0;

  if (lm35_count > 0)
  {
    // LM35 gives 10 mV per degree. With a 1100 mV reference: T x 100 = adc * 11000 / 1024
    uint16_t adc_avg = (uint16_t)(lm35_sum / lm35_count);
    lm35_x100 = (int32_t)(((uint32_t)adc_avg * 11000UL + 512UL) / 1024UL);
    has_lm35 = 1;
    lm35_sum = 0;
    lm35_count = 0;
  }

  // Use only the sensors that gave a value in this interval
  uint8_t has_mpu = imu->n > 0;
  if (has_lm35 || has_mpu)
  {
    int32_t mpu_x100 = (int32_t)imu->temp_x10 * 10L;
    int32_t new_x100;
    if (has_lm35 && has_mpu)
      new_x100 = (lm35_x100 + mpu_x100) / 2;
    else if (has_lm35)
      new_x100 = lm35_x100;
    else
      new_x100 = mpu_x100;

    // Exponential moving average: each report moves 1/16 of the way to the new value (about 3 s)
    if (!filter_ready)
    {
      filter_x16 = new_x100 * 16L;
      filter_ready = 1;
    }
    else
    {
      filter_x16 += new_x100 - round_div(filter_x16, 16);
    }
  }
  return (int16_t)round_div(round_div(filter_x16, 16), 10);
}

// ============================================================================
// GPS CONFIGURATION AT BOOT
// ============================================================================

// Assembles received characters into one NMEA sentence
static char nmea_line[100];
static uint8_t nmea_len = 0;

// Adds one character; returns 1 when nmea_line holds a complete sentence
static uint8_t nmea_add_char(char c)
{
  // A '$' after bytes that are not a sentence (UBX answer, wrong baud rate) starts a new line
  if (c == '$' && nmea_len > 0 && nmea_line[0] != '$')
    nmea_len = 0;

  if (c == '\n' || c == '\r')
  {
    uint8_t complete = nmea_len > 0 && nmea_line[0] == '$';
    nmea_line[nmea_len] = '\0';
    nmea_len = 0;
    return complete;
  }

  if (nmea_len < sizeof(nmea_line) - 1)
    nmea_line[nmea_len++] = c;
  return 0;
}

// Listens at the current baud rate for up to 1300 ms; returns 1 if a valid NMEA sentence arrives
uint8_t detect_gps_nmea(void)
{
  uart_rx_flush();
  nmea_len = 0;
  wait_start(1300);
  while (!flag_gps_wait_done)
  {
    if (uart_available() && nmea_add_char(uart_receive()) &&
        strlen(nmea_line) > 6 && nmea_checksum_ok(nmea_line))
      return 1;
  }
  return 0;
}

// Result of a configuration command
#define UBX_NO_REPLY 0
#define UBX_ACK_OK 1    // Accepted
#define UBX_ACK_NAK 2   // Rejected
#define UBX_SKIPPED 255 // Not sent
#define UBX_ACK_LEN 10  // Size of the GPS answer

// Checks whether 10 bytes are the GPS answer to the command (cls_id, msg_id). Layout of the answer:
//   B5 62 | 05 | 01 = accepted, 00 = rejected | 02 00 | class | id | checksum A | checksum B
static uint8_t ubx_check_ack(const uint8_t *f, uint8_t cls_id, uint8_t msg_id)
{
  if (f[0] != 0xB5 || f[1] != 0x62 || f[2] != 0x05 || f[3] > 1 || f[4] != 0x02 || f[5] != 0x00 ||
      f[6] != cls_id || f[7] != msg_id)
    return UBX_NO_REPLY;

  // Fletcher-8 checksum over everything between the sync bytes and the checksum itself
  uint8_t ck_a = 0, ck_b = 0;
  for (uint8_t i = 2; i < 8; i++)
  {
    ck_a += f[i];
    ck_b += ck_a;
  }
  if (f[8] != ck_a || f[9] != ck_b)
    return UBX_NO_REPLY;
  return f[3] ? UBX_ACK_OK : UBX_ACK_NAK;
}

// Sends a UBX command and waits up to 400 ms for the answer.
// The last 10 received bytes are kept in a sliding window, which is checked after every new byte.
uint8_t send_ubx_wait_ack(const uint8_t *data, size_t len, uint8_t use_exact_bb)
{
  uint8_t cls_id = pgm_read_byte(&data[2]); // The answer repeats the class and id of the command
  uint8_t msg_id = pgm_read_byte(&data[3]);
  uint8_t window[UBX_ACK_LEN] = {0};

  uart_rx_flush();
  send_ubx_bytes(data, len, use_exact_bb);
  wait_start(400);
  while (!flag_gps_wait_done)
  {
    if (!uart_available())
      continue;

    memmove(window, window + 1, UBX_ACK_LEN - 1);
    window[UBX_ACK_LEN - 1] = (uint8_t)uart_receive();
    uint8_t result = ubx_check_ack(window, cls_id, msg_id);
    if (result != UBX_NO_REPLY)
    {
      wait_ms_timer(50); // Give the GPS time to apply the command
      return result;
    }
  }
  return UBX_NO_REPLY;
}

// One UBX packet in Flash and its size
typedef struct
{
  const uint8_t *pkt;
  uint8_t len;
} UbxCmd;

// Everything the GPS needs after it is powered on, in this order.
// At boot the first four are sent one by one to check the answers; the recovery sends the whole table.
#define UBX_CMD(packet) {packet, (uint8_t)sizeof(packet)}
static const UbxCmd gps_cmds[] PROGMEM = {
    UBX_CMD(UBX_SYNC_FF),
    UBX_CMD(UBX_SBAS_OFF),
    UBX_CMD(UBX_CONTINUOUS),
    UBX_CMD(UBX_5HZ),
    UBX_CMD(UBX_AUTOMOTIVE),
    UBX_CMD(UBX_GGA_OFF),
    UBX_CMD(UBX_GLL_OFF),
    UBX_CMD(UBX_GSA_OFF),
    UBX_CMD(UBX_GSV_OFF),
    UBX_CMD(UBX_VTG_OFF)};
#define GPS_CMDS ((uint8_t)(sizeof(gps_cmds) / sizeof(gps_cmds[0])))
#define GPS_FIRST_UNCHECKED_CMD 4 // UBX_AUTOMOTIVE

// Prints the answer to one command, e.g. " 5hz=ACK_OK"
static void print_ack(const char *name_P, uint8_t code)
{
  uart_print_P(name_P);
  if (code == UBX_ACK_OK)       uart_print_P(PSTR("ACK_OK"));
  else if (code == UBX_ACK_NAK) uart_print_P(PSTR("ACK_NAK"));
  else if (code == UBX_SKIPPED) uart_print_P(PSTR("SKIP"));
  else                          uart_print_P(PSTR("NO_REPLY"));
}

// The GPS is already at 115200 bps (only the Nano was reset): put it back at 9600 bps, where the
// hardware UART is accurate. Returns 1 if the GPS now talks at 9600 bps.
static uint8_t gps_back_to_9600(uint8_t *ack_clear)
{
  send_ubx_bytes(UBX_SYNC_FF, sizeof(UBX_SYNC_FF), 1);
  wait_ms_timer(50);
  *ack_clear = send_ubx_wait_ack(UBX_CFG_CLEAR, sizeof(UBX_CFG_CLEAR), 1);
  send_ubx_bytes(UBX_BAUD_9600, sizeof(UBX_BAUD_9600), 1);
  wait_ms_timer(150);

  uart_init_9600();
  wait_ms_timer(50);
  if (detect_gps_nmea())
    return 1;

  uart_init_115200(); // It did not change: keep talking at 115200
  wait_ms_timer(50);
  return 0;
}

// Configures the GPS: 5 Hz, automotive mode, only RMC sentences, 115200 bps
static void gps_setup(void)
{
  // 1. Find out the current speed of the GPS and bring it to 9600 bps
  uint8_t ack_clear = UBX_SKIPPED;
  uint8_t at_9600 = 1;
  uart_init_115200();
  uint8_t was_115200 = detect_gps_nmea();
  if (was_115200)
  {
    at_9600 = gps_back_to_9600(&ack_clear);
  }
  else
  {
    uart_init_9600();
    wait_ms_timer(50);
  }

  // 2. Send the configuration (in software at exactly 115200 bps if the GPS did not go back to 9600)
  uint8_t use_bb = !at_9600;
  send_ubx_bytes(UBX_SYNC_FF, sizeof(UBX_SYNC_FF), use_bb);
  wait_ms_timer(50);
  uint8_t ack_sbas = send_ubx_wait_ack(UBX_SBAS_OFF, sizeof(UBX_SBAS_OFF), use_bb);
  uint8_t ack_rxm = send_ubx_wait_ack(UBX_CONTINUOUS, sizeof(UBX_CONTINUOUS), use_bb);
  uint8_t ack_5hz = send_ubx_wait_ack(UBX_5HZ, sizeof(UBX_5HZ), use_bb);
  if (ack_5hz == UBX_NO_REPLY) // The most important command gets a second try
  {
    wait_ms_timer(100);
    ack_5hz = send_ubx_wait_ack(UBX_5HZ, sizeof(UBX_5HZ), use_bb);
  }
  for (uint8_t i = GPS_FIRST_UNCHECKED_CMD; i < GPS_CMDS; i++)
  {
    send_ubx_bytes((const uint8_t *)pgm_read_word(&gps_cmds[i].pkt), pgm_read_byte(&gps_cmds[i].len), use_bb);
    wait_ms_timer(50);
  }

  // 3. Switch to 115200 bps at the very end. It is not saved, so the next power-on starts at 9600 again
  uint8_t link_ok = 1;
  if (at_9600)
  {
    send_ubx_bytes(UBX_BAUD_115200, sizeof(UBX_BAUD_115200), 0);
    wait_ms_timer(200);
    uart_init_115200();
    wait_ms_timer(100);
    link_ok = detect_gps_nmea();
  }
  else
  {
    uart_init_115200();
  }

  // 4. One diagnostic line for the serial monitor
  uart_print_P(PSTR("[GPS_DIAG] init="));
  if (!was_115200)  uart_print_P(PSTR("9600->115200"));
  else if (at_9600) uart_print_P(PSTR("115200->9600->115200"));
  else              uart_print_P(PSTR("STUCK_115200"));
  print_ack(PSTR(" clr="), ack_clear);
  print_ack(PSTR(" sbas="), ack_sbas);
  print_ack(PSTR(" rxm="), ack_rxm);
  print_ack(PSTR(" 5hz="), ack_5hz);
  uart_print_P(link_ok ? PSTR(" link=OK\r\n") : PSTR(" link=FAIL\r\n"));
}

// ============================================================================
// DATE AND TIME: GPS UTC -> PORTUGAL LOCAL TIME
// ============================================================================

// Parses two ASCII digits into an unsigned byte; returns 1 on success, 0 if non-digit
static uint8_t parse_two_digits(const char *p, uint8_t *out)
{
  if (p[0] < '0' || p[0] > '9' || p[1] < '0' || p[1] > '9')
    return 0;
  *out = (uint8_t)((p[0] - '0') * 10U + (p[1] - '0'));
  return 1;
}

// Returns the number of days in a given Gregorian calendar month (handles leap years)
uint8_t days_in_month(uint16_t year, uint8_t month)
{
  static const uint8_t dim[12] PROGMEM = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
  if (month < 1 || month > 12)
    return 31;
  uint8_t d = pgm_read_byte(&dim[month - 1]);
  if (month == 2 && (((year % 4U == 0U) && (year % 100U != 0U)) || (year % 400U == 0U)))
  {
    d = 29;
  }
  return d;
}

// Tomohiko Sakamoto's day-of-week algorithm (0 = Sunday .. 6 = Saturday)
uint8_t day_of_week(uint16_t year, uint8_t month, uint8_t day)
{
  static const uint8_t t[12] PROGMEM = {0, 3, 2, 5, 0, 3, 5, 1, 4, 6, 2, 4};
  if (month < 3U)
  {
    year--;
  }
  return (uint8_t)((year + year / 4U - year / 100U + year / 400U + pgm_read_byte(&t[month - 1U]) + day) % 7U);
}

// Returns 1 during summer time in mainland Portugal (UTC+1) and 0 in winter (UTC+0).
// EU rule: from the last Sunday of March to the last Sunday of October, changing at 01:00 UTC.
uint8_t is_portugal_dst_utc(uint16_t year, uint8_t month, uint8_t day, uint8_t hour)
{
  if (month < 3U || month > 10U)
    return 0; // November to February: winter
  if (month > 3U && month < 10U)
    return 1; // April to September: summer

  // March and October both have 31 days, so the last Sunday is found going back from day 31
  uint8_t last_sunday = (uint8_t)(31U - day_of_week(year, month, 31U));
  uint8_t changed = (day > last_sunday) || (day == last_sunday && hour >= 1U);
  return (month == 3U) ? changed : !changed;
}

// Converts the RMC time and date ("HHMMSS.sss" and "DDMMYY", UTC) into "YYYY-MM-DD HH:MM:SS.mmm" local time.
// If anything is wrong the output is not changed.
void format_nmea_to_pt_iso(const char *utc_time, const char *utc_date, char *out_buf, uint8_t out_size)
{
  if (strlen(utc_time) < 6U || strlen(utc_date) < 6U)
    return;

  uint8_t hour, min, sec, day, month, yy;
  if (!parse_two_digits(&utc_time[0], &hour) ||
      !parse_two_digits(&utc_time[2], &min) ||
      !parse_two_digits(&utc_time[4], &sec) ||
      !parse_two_digits(&utc_date[0], &day) ||
      !parse_two_digits(&utc_date[2], &month) ||
      !parse_two_digits(&utc_date[4], &yy))
    return;

  // Before it sees satellites the NEO-6M reports old dates (e.g. 1980-01-06): reject them
  if (hour > 23U || min > 59U || sec > 59U || yy < 24U || yy > 79U)
    return;
  uint16_t year = (uint16_t)(2000U + yy);
  if (month < 1U || month > 12U || day < 1U || day > days_in_month(year, month))
    return;

  // Up to three decimals of a second: hundreds, tens and units of a millisecond
  uint16_t ms = 0;
  if (utc_time[6] == '.')
  {
    uint8_t weight = 100;
    for (uint8_t i = 7; i < 10U && utc_time[i] >= '0' && utc_time[i] <= '9'; i++)
    {
      ms += (uint16_t)(utc_time[i] - '0') * weight;
      weight /= 10U;
    }
  }

  // Summer time adds one hour, which can move the date to the next day, month or year
  if (is_portugal_dst_utc(year, month, day, hour))
  {
    hour++;
    if (hour > 23U)
    {
      hour = 0;
      day++;
    }
    if (day > days_in_month(year, month))
    {
      day = 1;
      month++;
    }
    if (month > 12U)
    {
      month = 1;
      year++;
    }
  }

  snprintf_P(out_buf, out_size, PSTR("%04u-%02u-%02u %02u:%02u:%02u.%03u"),
             year, (unsigned)month, (unsigned)day,
             (unsigned)hour, (unsigned)min, (unsigned)sec, ms);
}

// ============================================================================
// GPS RECEPTION ($GPRMC / $GNRMC) - checksum and speed conversion are in telemetry_logic.h
// ============================================================================

// No valid fix: clear the position so a false one is never plotted, and leave the speed unknown (empty)
static void gps_clear_fix(void)
{
  strcpy_P(gps.status, PSTR("V"));
  strcpy_P(gps.lat, PSTR("0.0"));
  strcpy_P(gps.lon, PSTR("0.0"));
  gps.ns[0] = '\0';
  gps.ew[0] = '\0';
  gps.speed[0] = '\0';
  gps.course[0] = '\0';
}

// Copies text into a buffer of 'size' bytes; longer text is cut, and the result always ends in '\0'
static void copy_field(char *dst, const char *src, uint8_t size)
{
  strncpy(dst, src, size - 1);
  dst[size - 1] = '\0';
}

// Same, but keeps the previous value when the GPS left the field empty
static void copy_if_present(char *dst, const char *src, uint8_t size)
{
  if (src[0] != '\0')
    copy_field(dst, src, size);
}

// Cuts the sentence at the commas, in place: field[0] = "$GPRMC", field[1] = time, field[2] = status...
// Fields that do not exist are left as empty text.
static void split_fields(char *sentence, char *field[], uint8_t max_fields)
{
  uint8_t n = 0;
  char *p = sentence;
  field[n++] = p;
  for (; *p && *p != '*'; p++)
  {
    if (*p == ',')
    {
      *p = '\0';
      if (n < max_fields)
        field[n++] = p + 1;
    }
  }
  *p = '\0'; // Remove the checksum
  while (n < max_fields)
    field[n++] = p;
}

// Position of each value in an RMC sentence:
// $GPRMC,time,status,lat,N/S,lon,E/W,speed,course,date,...*checksum
enum { RMC_TIME = 1, RMC_STATUS, RMC_LAT, RMC_NS, RMC_LON, RMC_EW, RMC_SPEED, RMC_COURSE, RMC_DATE, RMC_FIELDS };

// Reads a valid RMC sentence into 'gps' (the sentence is cut into pieces)
static void parse_rmc(char *sentence)
{
  char *field[RMC_FIELDS];
  split_fields(sentence, field, RMC_FIELDS);

  // The time can be right even without a position fix
  format_nmea_to_pt_iso(field[RMC_TIME], field[RMC_DATE], gps.timestamp, sizeof(gps.timestamp));

  if (field[RMC_STATUS][0] != 'A')
  {
    gps_clear_fix();
    return;
  }

  strcpy_P(gps.status, PSTR("A"));
  copy_if_present(gps.lat, field[RMC_LAT], sizeof(gps.lat));
  copy_if_present(gps.ns, field[RMC_NS], sizeof(gps.ns));
  copy_if_present(gps.lon, field[RMC_LON], sizeof(gps.lon));
  copy_if_present(gps.ew, field[RMC_EW], sizeof(gps.ew));
  copy_field(gps.course, field[RMC_COURSE], sizeof(gps.course));
  copy_field(gps.speed, field[RMC_SPEED], sizeof(gps.speed));
  format_speed_kmh(gps.speed); // Knots -> km/h; empty stays empty
}

// Handles one complete sentence in nmea_line
static void gps_handle_sentence(void)
{
  // Ignore sentences damaged on the way (wrong checksum) or too short to have a name
  if (!nmea_checksum_ok(nmea_line) || strlen(nmea_line) <= 6)
    return;

  const char *type = &nmea_line[3]; // "$GPRMC": the name starts after '$' and the two-letter talker
  gps_rec_sentence(&gps_rec, now_ms(), type);

  uint8_t is_gps = nmea_line[1] == 'G' && (nmea_line[2] == 'P' || nmea_line[2] == 'N');
  if (!is_gps || strncmp(type, "RMC", 3) != 0)
    return;

  parse_rmc(nmea_line);
  gps_seq++;
  last_rmc_ms = now_ms();
  gps_seen = 1;
  gps_fresh = 1;
  fix_pending = 1;
}

// Processes every byte that the RX interrupt has stored since the last call
static void gps_service(void)
{
  uint8_t received = 0;
  while (uart_available())
  {
    received = 1;
    if (nmea_add_char(uart_receive()))
      gps_handle_sentence();
  }
  if (received)
    gps_rec_byte(&gps_rec, now_ms());
}

// ============================================================================
// GPS RECOVERY (decisions in telemetry_logic.h, UART handling here)
// ============================================================================
// If only the GPS loses power it comes back at 9600 bps, 1 Hz and with all sentences.
// The recovery sends one packet at 9600 bps to change its speed, then the configuration again.
// It does not wait for answers: the result is checked in the sentences that arrive.

// Starts sending "sync bytes + change to 115200" at 9600 bps, in the background (about 31 ms)
static void gps_probe_start(void)
{
  memcpy_P(tx_buf, UBX_SYNC_FF, sizeof(UBX_SYNC_FF));
  memcpy_P(tx_buf + sizeof(UBX_SYNC_FF), UBX_BAUD_115200, sizeof(UBX_BAUD_115200));
  uart_init_9600();
  uart_tx_start(sizeof(UBX_SYNC_FF) + sizeof(UBX_BAUD_115200));
}

// Sends the next few bytes of one command, so the main loop never stops for long.
// Returns 1 when the command is complete.
static uint8_t gps_command_send_part(uint8_t cmd, uint8_t *sent)
{
  const uint8_t *pkt = (const uint8_t *)pgm_read_word(&gps_cmds[cmd].pkt);
  uint8_t len = pgm_read_byte(&gps_cmds[cmd].len);
  uint8_t n = (uint8_t)(len - *sent);
  if (n > GPS_BB_CHUNK)
    n = GPS_BB_CHUNK;
  send_ubx_bytes(pkt + *sent, n, 1); // At 115200 the GPS only understands the exact software timing
  *sent += n;
  return *sent >= len;
}

// Call once per loop pass. Returns 1 while the next report must wait because the line is in use.
static uint8_t gps_recovery_service(uint32_t now, uint32_t since_report)
{
  static uint8_t active = GPS_ACT_NONE; // Transmission in progress
  static uint8_t cmd_sent = 0;          // Bytes of the current command already sent
  uint8_t tx_idle = !uart_tx_busy() && (UCSR0A & (1 << TXC0)); // TXC0: the last bit has left the pin

  if (active == GPS_ACT_NONE)
  {
    active = gps_rec_next(&gps_rec, now, since_report, tx_idle);
    cmd_sent = 0;
    if (active == GPS_ACT_PROBE)
    {
      gps_probe_start();
      return 1;
    }
  }

  switch (active)
  {
  case GPS_ACT_PROBE:
    if (!tx_idle)
      return 1;
    uart_init_115200(); // The packet has left: back to the normal speed
    uart_rx_flush();    // Drop what was received at the wrong speed
    gps_rec_probe_done(&gps_rec, now);
    active = GPS_ACT_NONE;
    return 0;

  case GPS_ACT_COMMAND:
    if (!gps_command_send_part(gps_rec.cfg_step, &cmd_sent))
      return 1;
    gps_rec_command_done(&gps_rec, now, GPS_CMDS);
    active = GPS_ACT_NONE;
    return 0;

  default:
    return gps_rec.quiet;
  }
}

// ============================================================================
// SYSTEM INITIALIZATION
// ============================================================================
void setup_inits(void)
{
  // 1. Pins, analog inputs, 1 ms clock (the LED starts blinking here), fan and I2C bus
  gpio_init();
  adc_init();
  timer0_init_1ms();
  sei();
  pwm_init();
  TWI_Init();
  TWI_Recover(); // A reset in the middle of a read can leave a sensor holding SDA low

  // 2. The NEO-6M needs about 1.5 s after power-on before it accepts commands
  wait_ms_timer(1500);
  gps_setup();

  // 3. I2C sensors
  MPU6050_Init();
  BH1750_Start();

  // 4. Start the main loop without old bytes from the GPS setup
  uart_rx_flush();
  nmea_len = 0;
}

// ============================================================================
// TRIP PUSHBUTTON (D8)
// ============================================================================
// Normally closed button with a pull-up: released = 0, pressed = 1.
// Short press: trip = 1 (start recording). Hold for 2 s: trip = 0 (stop).
static uint8_t btn_stable = 0;       // Button state after debouncing
static uint8_t btn_db_cnt = 0;       // Ticks that the pin has been different from btn_stable
static uint16_t btn_press_ticks = 0; // How long the button has been pressed
static uint8_t btn_long_fired = 0;   // The stop command of this press was already given

static uint8_t button_read(void)
{
  return (PINB & (1 << PB0)) != 0;
}

// Ignores a button that is already "pressed" at power-on (for example, unplugged)
static void button_init(void)
{
  btn_stable = button_read();
  btn_long_fired = btn_stable;
}

// Stores a command; trip_seq changes every time, even if the command is the same as before
static void trip_command(uint8_t start)
{
  trip_flag = start;
  trip_seq++;
}

// Call once per 5 ms tick
static void button_service(void)
{
  // 1. Debounce: accept a new state only after 30 ms without going back
  uint8_t raw = button_read();
  uint8_t changed = 0;
  if (raw == btn_stable)
  {
    btn_db_cnt = 0;
  }
  else if (++btn_db_cnt >= BTN_DEBOUNCE_TICKS)
  {
    btn_db_cnt = 0;
    btn_stable = raw;
    changed = 1;
  }

  // 2. Just pressed: start timing. Released before 2 s: short press, start the trip
  if (changed && btn_stable)
  {
    btn_press_ticks = 0;
    btn_long_fired = 0;
  }
  else if (changed && !btn_long_fired)
  {
    trip_command(1);
  }

  // 3. Held for 2 s: stop the trip, once, without waiting for the release
  if (btn_stable && !btn_long_fired && ++btn_press_ticks >= BTN_LONG_PRESS_TICKS)
  {
    btn_long_fired = 1;
    trip_command(0);
  }
}

// ============================================================================
// COOLING FAN
// ============================================================================

// Sets the fan speed from the temperature in whole degrees. It turns on at 20 C and off below 19 C;
// the 1 degree difference (hysteresis) stops it from switching on and off all the time.
void adjust_pwm_fan(int16_t temperature)
{
  static uint8_t fan_running = 0;

  if (temperature < 19 || (!fan_running && temperature < 20))
  {
    OCR1B = 0;
    fan_running = 0;
  }
  else if (!fan_running)
  {
    OCR1B = 1023; // Full power until the next report (200 ms), to get the fan moving
    fan_running = 1;
  }
  else if (temperature >= 40)
  {
    OCR1B = 1023; // 100%
  }
  else
  {
    // From 20% to 92%, one step of 8% for every 2 degrees above 20 C
    uint8_t steps = (temperature > 20) ? (uint8_t)((temperature - 20) / 2) : 0;
    OCR1B = 200 + steps * 82;
  }
}

// ============================================================================
// JSON REPORT (5 Hz)
// ============================================================================
static MPU6050_Accum imu_sum;    // Raw samples since the last report
static MPU6050_SI_Data imu;      // Averages of the last interval, in real units
static uint32_t last_report_ms = 0;

// AVR printf has no %f by default, so a value x 100 is printed as sign, integer part and two decimals
#define SGN(v) ((v) < 0 ? "-" : "")
#define INT_PART(v) (labs(v) / 100L)
#define DECIMALS(v) ((unsigned)(labs(v) % 100L))

// Builds the JSON line in tx_buf and starts sending it in the background.
// The order of the arguments is the order of the fields in REPORT_JSON_FMT (telemetry_logic.h).
static void send_report(uint16_t counter, int16_t temp_x10)
{
  char lux_field[LUX_BUF_SIZE];
  format_lux(lux_field, lux_known, lux_raw);
  uint16_t abs_temp = (uint16_t)abs(temp_x10);

  int len = snprintf_P(tx_buf, sizeof(tx_buf), PSTR(REPORT_JSON_FMT),
                       counter,
                       gps.timestamp, gps.status, gps.lat, gps.ns, gps.lon, gps.ew, gps.speed, gps.course,
                       (unsigned)gps_seq,
                       SGN(temp_x10), abs_temp / 10, abs_temp % 10,
                       (unsigned)battery_life,
                       (unsigned)trip_flag, (unsigned)trip_seq,
                       imu.ax, imu.ay, imu.az,
                       SGN(imu.gx), INT_PART(imu.gx), DECIMALS(imu.gx),
                       SGN(imu.gy), INT_PART(imu.gy), DECIMALS(imu.gy),
                       SGN(imu.gz), INT_PART(imu.gz), DECIMALS(imu.gz),
                       lux_field);
  if (len <= 0)
    return;
  if (len >= (int)sizeof(tx_buf))
    len = sizeof(tx_buf) - 1; // Cannot happen with TX_BUF_SIZE as tested, but never send past the buffer
  uart_tx_start((uint16_t)len);
}

// Call once per loop pass: when a report is due, prepares all values and sends it
static void report_service(void)
{
  static uint16_t counter = 0;
  static uint8_t reports_since_bat = BAT_READ_EVERY_REPORTS - 1; // First battery reading right after the first report

  uint32_t now = now_ms();
  uint32_t since_report = now - last_report_ms;
  uint32_t since_rmc = gps_seen ? now - last_rmc_ms : UINT32_MAX;

  // GPS silent: do not keep showing the last position and speed
  if (gps_fresh && since_rmc >= GPS_LOST_MS)
  {
    gps_fresh = 0;
    gps_clear_fix();
  }

  // Not now if the GPS recovery needs the line, the last report is still leaving, or it is too early
  uint8_t line_in_use = gps_recovery_service(now, since_report);
  if (line_in_use || uart_tx_busy() || !report_due(since_report, fix_pending, since_rmc))
    return;
  last_report_ms = now;
  fix_pending = 0;
  counter++;

  // Average of the about 40 IMU samples of this interval, then start a new sum
  MPU6050_Average_SI(&imu_sum, &imu);
  memset(&imu_sum, 0, sizeof(imu_sum));

  int16_t temp_x10 = temperature_update(&imu);
  adjust_pwm_fan(temp_x10 / 10);

  // Battery: once every 25 reports (5 s), and only if the LM35 reference is stable
  if (adc_state == ADC_STATE_TEMP && ++reports_since_bat >= BAT_READ_EVERY_REPORTS)
  {
    reports_since_bat = 0;
    battery_start();
  }

  send_report(counter, temp_x10);
}

// ============================================================================
// MAIN PROGRAM
// ============================================================================
int main(void)
{
  setup_inits();
  wdt_enable(WDTO_2S); // The watchdog resets the board if the loop below stops for 2 s
  button_init();
  uart_print_P(PSTR("Starting GPS and Stabilized Temp Test...\r\n"));

  flag_5ms = 0;
  last_report_ms = now_ms();
  gps_rec_init(&gps_rec, last_report_ms);

  while (1)
  {
    wdt_reset(); // "Still alive"

    gps_service(); // 1. GPS bytes that arrived in the meantime

    if (flag_5ms) // 2. Sensors, 200 times per second
    {
      flag_5ms = 0;
      button_service();
      MPU6050_Service(&imu_sum);
      BH1750_Service();
      adc_service();
    }

    report_service(); // 3. JSON line, 5 times per second
  }
}
