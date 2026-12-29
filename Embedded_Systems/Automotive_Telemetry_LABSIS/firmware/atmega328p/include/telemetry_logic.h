#ifndef TELEMETRY_LOGIC_H
#define TELEMETRY_LOGIC_H

// Pure logic (no hardware registers) shared by the firmware and the host-side test in test/.
// On a PC the flash-string functions map to their standard C equivalents.
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#ifdef __AVR__
#include <avr/pgmspace.h>
#else
#define PSTR(s) (s)
#define strcpy_P strcpy
#define snprintf_P snprintf
#endif

// ============================================================================
// REPORT TIMING (all in ms)
// ============================================================================
#define REPORT_PERIOD_MS 200  // Report period while the GPS is silent (5 Hz)
#define REPORT_MAX_GAP_MS 250 // Backup deadline while the GPS is talking but the next RMC is late
#define REPORT_MIN_GAP_MS 100 // Minimum spacing, so a late RMC never follows a backup report immediately
#define GPS_ALIVE_MS 300      // An RMC younger than this means the GPS is still talking
#define GPS_LOST_MS 1000      // No valid RMC for this long: position, speed and course are cleared

// ============================================================================
// JSON LINE
// ============================================================================
// Worst-case line (every field at the widest value its type or buffer allows) is 368 characters + '\n'.
// ESP8266 limits: 511 characters in rx_buffer, and 481 bytes of MQTT payload
// (PubSubClient 512 - 5 header - 2 - 24 topic). test/test_logic checks these numbers.
#define TX_BUF_SIZE 480
#define SPEED_BUF_SIZE 10 // "1851.998" + '\0'
#define LUX_BUF_SIZE 13   // ,"lux":54613 + '\0'

// Keys up to "gyroZ" are read by the ESP8266, Node-RED and LABSIS: do not rename or reorder them.
// The keys after "gyroZ" have no spaces, to keep the line short.
#define REPORT_JSON_FMT                                                                             \
  "{\"counter\":%u, \"timestamp\":\"%s\", \"status\":\"%s\", "                                      \
  "\"lat\":\"%s\", \"ns\":\"%s\", \"lon\":\"%s\", \"ew\":\"%s\", \"speed\":\"%s\", "                \
  "\"course\":\"%s\", \"gps\":%u, "                                                                 \
  "\"temp\":%s%u.%u, \"battery_life\":%u, "                                                         \
  "\"trip\":%u, \"trip_seq\":%u, "                                                                  \
  "\"accelX\":%d, \"accelY\":%d, \"accelZ\":%d, "                                                   \
  "\"gyroX\":%s%ld.%02u, \"gyroY\":%s%ld.%02u, \"gyroZ\":%s%ld.%02u"                                \
  "%s}\n" /* the last %s is the "lux" field, or nothing if the sensor does not answer */

// ============================================================================
// NMEA CHECKSUM
// ============================================================================
// Value of one hexadecimal digit, or 0xFF if the character is not one
static uint8_t hex_val(char c)
{
  if (c >= '0' && c <= '9')
    return (uint8_t)(c - '0');
  if (c >= 'A' && c <= 'F')
    return (uint8_t)(c - 'A' + 10);
  if (c >= 'a' && c <= 'f')
    return (uint8_t)(c - 'a' + 10);
  return 0xFF;
}

// Validates NMEA checksum "$...*HH": XOR of all characters between '$' and '*' must equal HH.
static uint8_t nmea_checksum_ok(const char *s)
{
  if (*s != '$')
    return 0;
  s++;
  uint8_t cs = 0;
  while (*s && *s != '*')
  {
    cs ^= (uint8_t)*s++;
  }
  if (*s != '*')
    return 0;
  s++;
  uint8_t hi = hex_val(s[0]);
  uint8_t lo = (hi == 0xFF) ? 0xFF : hex_val(s[1]);
  if (hi > 15 || lo > 15)
    return 0;
  return (uint8_t)((hi << 4) | lo) == cs;
}

// ============================================================================
// SPEED CONVERSION
// ============================================================================
// Converts NMEA speed from knots to km/h with 3 decimals using integer math (1 knot = 1.852 km/h),
// with < 1.2 km/h deadband. The string is converted in place (buffer of SPEED_BUF_SIZE).
// An empty or unreadable input gives an empty string (= unknown speed).
static void format_speed_kmh(char *speed)
{
  uint16_t knots = 0;   // Integer part
  uint16_t milli = 0;   // Decimal part in thousandths of a knot
  uint8_t decimals = 0;
  uint8_t digits = 0;
  uint8_t has_point = 0;

  // Read the digits before and after the decimal point; any other character makes the speed unknown
  for (const char *p = speed; *p; p++)
  {
    if (*p == '.' && !has_point)
    {
      has_point = 1;
    }
    else if (*p >= '0' && *p <= '9')
    {
      uint8_t d = (uint8_t)(*p - '0');
      digits = 1;
      if (!has_point)
      {
        if (knots < 1000)
          knots = (uint16_t)(knots * 10U + d); // Stops growing once out of range
      }
      else if (decimals < 3)
      {
        milli = (uint16_t)(milli * 10U + d);
        decimals++;
      }
    }
    else
    {
      digits = 0;
      break;
    }
  }

  if (!digits || knots > 999)
  {
    speed[0] = '\0';
    return;
  }

  // Fill in missing decimals: "5.2" is 5 knots and 200 thousandths
  while (decimals < 3)
  {
    milli *= 10U;
    decimals++;
  }

  // Thousandths of a knot -> thousandths of km/h, rounded (999999 * 1852 still fits uint32_t)
  uint32_t milliknots = (uint32_t)knots * 1000UL + milli;
  uint32_t kmh_milli = (milliknots * 1852UL + 500UL) / 1000UL;

  if (kmh_milli < 1200) // Filter stationary GPS drift noise below 1.2 km/h
  {
    strcpy_P(speed, PSTR("0.000"));
  }
  else
  {
    snprintf_P(speed, SPEED_BUF_SIZE, PSTR("%u.%03u"),
               (unsigned)(kmh_milli / 1000UL), (unsigned)(kmh_milli % 1000UL));
  }
}

// ============================================================================
// LIGHT SENSOR
// ============================================================================
// Writes the "lux" field. The BH1750 datasheet gives lux = raw / 1.2, which is raw * 5 / 6 in integers.
// Without a valid reading the whole field is left out: unknown is not the same as 0 lux (darkness).
static void format_lux(char *out, uint8_t known, uint16_t raw)
{
  if (known)
    snprintf_P(out, LUX_BUF_SIZE, PSTR(",\"lux\":%u"), (uint16_t)(((uint32_t)raw * 5UL + 3UL) / 6UL));
  else
    out[0] = '\0';
}

// ============================================================================
// REPORT DECISION
// ============================================================================
// since_report_ms: time since the last report was sent
// fix_pending:     1 if a valid RMC arrived that no report has carried yet
// since_rmc_ms:    time since the last valid RMC (UINT32_MAX if there was never one)
static uint8_t report_due(uint32_t since_report_ms, uint8_t fix_pending, uint32_t since_rmc_ms)
{
  if (fix_pending)
    return since_report_ms >= REPORT_MIN_GAP_MS;

  // No new fix: wait a little longer while the GPS is talking, so one fix is not reported twice
  uint16_t limit = (since_rmc_ms < GPS_ALIVE_MS) ? REPORT_MAX_GAP_MS : REPORT_PERIOD_MS;
  return since_report_ms >= limit;
}

// ============================================================================
// GPS RECOVERY
// ============================================================================
// The GPS is only configured at boot. A NEO-6M that loses power alone comes back with its defaults:
// 9600 bps, 1 Hz, all NMEA sentences. The recovery has two parts:
//   1. Silent GPS that still sends unreadable bytes (wrong baud rate): stop the reports for GPS_QUIET_MS,
//      then send one "switch to 115200" packet at 9600 bps.
//   2. Once valid sentences arrive again: send the configuration commands, one between two reports.
// The quiet time is needed because a u-blox receiver turns its RX off after more than 100 frame errors
// in one second, which the 115200 bps reports cause at 9600 bps.
#define GPS_SILENT_MS 3000           // No checksum-valid NMEA sentence for this long (a tunnel still sends RMC)
#define GPS_WRONG_BAUD_MS 1500       // A byte this recent while silent: the GPS is talking at another baud rate
#define GPS_PROBE_INTERVAL_MS 10000  // Time between two 9600 bps packets while it does not come back
#define GPS_QUIET_MS 1100            // Since the last report started, before the 9600 bps packet may be sent
#define GPS_CFG_GAP_MS 100           // Minimum pause between two configuration commands
#define GPS_CFG_SETTLE_MS 2000       // After configuring, ignore signs of an unconfigured GPS for this long
#define GPS_SLOW_RMC_MS 600          // RMC interval that shows the GPS is not at 5 Hz...
#define GPS_SLOW_RMC_COUNT 3         // ...when seen this many times in a row

typedef struct
{
  uint32_t last_nmea_ms;  // Last checksum-valid sentence
  uint32_t last_byte_ms;  // Last received byte, valid or not
  uint32_t last_rmc_ms;
  uint32_t last_probe_ms; // Last 9600 bps packet
  uint32_t last_cmd_ms;   // Last configuration command
  uint32_t cfg_done_ms;   // End of the last configuration
  uint8_t byte_seen;
  uint8_t probed;
  uint8_t rmc_seen;
  uint8_t slow_rmc;
  uint8_t need_cfg; // Commands still have to be sent
  uint8_t cfg_step; // Next command
  uint8_t quiet;    // Reports are on hold before the 9600 bps packet
} GpsRecovery;

#define GPS_ACT_NONE 0
#define GPS_ACT_PROBE 1   // The line has been quiet: send the 9600 bps packet now
#define GPS_ACT_COMMAND 2 // Send configuration command cfg_step

// Clears the recovery state; called once, right after the boot configuration
static void gps_rec_init(GpsRecovery *r, uint32_t now)
{
  memset(r, 0, sizeof(*r));
  r->last_nmea_ms = now; // The boot setup has just configured the GPS
  r->cfg_done_ms = now;
}

// Call when any byte arrives, readable or not: the GPS has power
static void gps_rec_byte(GpsRecovery *r, uint32_t now)
{
  r->byte_seen = 1;
  r->last_byte_ms = now;
}

// Call for every checksum-valid sentence; 'type' is its 3-letter name ("RMC", "GGA"...)
static void gps_rec_sentence(GpsRecovery *r, uint32_t now, const char *type)
{
  r->last_nmea_ms = now;

  if (strncmp(type, "RMC", 3) == 0)
  {
    uint32_t interval = now - r->last_rmc_ms;
    if (r->rmc_seen && interval >= GPS_SLOW_RMC_MS && interval < GPS_SILENT_MS)
    {
      if (r->slow_rmc < GPS_SLOW_RMC_COUNT)
        r->slow_rmc++;
    }
    else
    {
      r->slow_rmc = 0;
    }
    r->last_rmc_ms = now;
    r->rmc_seen = 1;
  }

  // Sentences that the configuration turns off, or a slow RMC: the GPS is not configured
  uint8_t unconfigured = strncmp(type, "GGA", 3) == 0 || strncmp(type, "GLL", 3) == 0 ||
                         strncmp(type, "GSA", 3) == 0 || strncmp(type, "GSV", 3) == 0 ||
                         strncmp(type, "VTG", 3) == 0 || r->slow_rmc >= GPS_SLOW_RMC_COUNT;
  if (unconfigured && !r->need_cfg && now - r->cfg_done_ms >= GPS_CFG_SETTLE_MS)
  {
    r->need_cfg = 1;
    r->cfg_step = 0;
  }
}

// What to do now. since_report_ms: time since the last report started; tx_idle: UART TX has finished.
static uint8_t gps_rec_next(GpsRecovery *r, uint32_t now, uint32_t since_report_ms, uint8_t tx_idle)
{
  uint8_t silent = (now - r->last_nmea_ms) >= GPS_SILENT_MS;

  if (r->quiet)
  {
    if (!silent)
      r->quiet = 0; // It came back on its own
    else if (tx_idle && since_report_ms >= GPS_QUIET_MS)
      return GPS_ACT_PROBE;
    return GPS_ACT_NONE;
  }

  if (silent)
  {
    r->need_cfg = 1; // Whatever comes back is configured again
    r->cfg_step = 0;
    if (r->byte_seen && (now - r->last_byte_ms) < GPS_WRONG_BAUD_MS &&
        (!r->probed || (now - r->last_probe_ms) >= GPS_PROBE_INTERVAL_MS))
      r->quiet = 1;
    return GPS_ACT_NONE;
  }

  // Commands go in the idle time right after a report, so no report is delayed
  if (r->need_cfg && tx_idle && since_report_ms >= 50 && since_report_ms < 100 &&
      (now - r->last_cmd_ms) >= GPS_CFG_GAP_MS)
    return GPS_ACT_COMMAND;

  return GPS_ACT_NONE;
}

// Call when the 9600 bps packet has been sent: reports may continue
static void gps_rec_probe_done(GpsRecovery *r, uint32_t now)
{
  r->last_probe_ms = now;
  r->probed = 1;
  r->quiet = 0;
  r->byte_seen = 0;
}

// Call when one configuration command has been sent: moves to the next one, or finishes
static void gps_rec_command_done(GpsRecovery *r, uint32_t now, uint8_t n_commands)
{
  r->last_cmd_ms = now;
  if (++r->cfg_step >= n_commands)
  {
    r->need_cfg = 0;
    r->cfg_step = 0;
    r->cfg_done_ms = now;
    r->slow_rmc = 0;
  }
}

#endif // TELEMETRY_LOGIC_H
