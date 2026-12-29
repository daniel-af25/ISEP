/*
 * LABSIS car telemetry - Wi-Fi bridge (ESP8266, NodeMCU v2)
 *
 * The Nano (ATmega328P) reads the sensors and sends one JSON line five times per second. This program:
 *   1. forwards every line, unchanged, to Node-RED over Wi-Fi (MQTT protocol);
 *   2. shows the main values and the recording state on a small OLED display;
 *   3. accepts new firmware over Wi-Fi (OTA, "over the air"), so the 3D-printed box can stay closed.
 *
 *   Pin (NodeMCU)   Connected to
 *   --------------  ------------------------------------------------------------
 *   D7 (GPIO13)     Serial input: JSON lines from the Nano, 115200 bps
 *   D8 (GPIO15)     Serial output (not used by this program)
 *   D2 (GPIO4)      OLED data (SDA)
 *   D1 (GPIO5)      OLED clock (SCL)
 *
 *   Nano --serial--> ESP8266 --MQTT "telemetry_01"--> Node-RED (dashboard, database)
 *                    ESP8266 <--MQTT "rec_status"---- Node-RED (is it recording?)
 *
 * Because the lines are forwarded as they are, a new field from the Nano (for example "lux")
 * reaches Node-RED without changing this program, as long as the line fits the MQTT buffer.
 */
#include <Arduino.h>
#include <ESP8266WiFi.h>
#include <ESP8266mDNS.h>             // Name on the local network: esp-telemetry.local
#include <ESP8266WebServer.h>        // Status page on port 80
#include <ESP8266HTTPUpdateServer.h> // Firmware upload from a browser (/update)
#include <ArduinoOTA.h>              // Firmware upload from PlatformIO
#include <PubSubClient.h>            // MQTT client
#include <WiFiManager.h>             // Setup page to choose the Wi-Fi network from a phone
#include <EEPROM.h>                  // Settings that survive a power cut
#include <Wire.h>                    // I2C bus of the OLED
#include <Adafruit_GFX.h>            // Text and shapes
#include <Adafruit_SSD1306.h>        // OLED driver

// =====================================================================
// 0. DEFAULT WI-FI, MQTT & OTA CREDENTIALS (EDIT HERE BEFORE FLASHING)
// =====================================================================
// Default hotspot credentials used on first boot (when Wi-Fi Flash is empty)
// or when resetting via the WiFiManager Captive Portal checkbox.
const char* DEFAULT_SSID        = "<SSID>";
const char* DEFAULT_PASSWORD    = "<PALAVRA_PASSE_WIFI>";
const char* DEFAULT_MQTT_SERVER = "<ENDERECO_DO_BROKER>";
const uint16_t DEFAULT_MQTT_PORT = 1883;

// Wireless firmware update (OTA) settings:
// - PlatformIO uses OTA_HOSTNAME + OTA_PASSWORD (via espota protocol)
// - Browser fallback at http://<IP>/update uses OTA_USER + OTA_PASSWORD
const char* OTA_HOSTNAME = "esp-telemetry";
const char* OTA_USER     = "admin";
const char* OTA_PASSWORD = "<PALAVRA_PASSE_OTA>";

// MQTT topics:
// - topic_telemetry : ESP8266 -> Node-RED 5 Hz JSON telemetry stream
// - topic_debug     : ESP8266 -> Node-RED online/offline state & 10s diagnostics
// - topic_rec_status: Node-RED -> ESP8266 "1"/"0" recording state. It is "retained": the broker keeps
//                     the last value and delivers it as soon as the ESP8266 connects
const char* topic_telemetry  = "isep/labsis/telemetry_01";
const char* topic_debug      = "isep/labsis/debug_01";
const char* topic_rec_status = "isep/labsis/rec_status";

// =====================================================================
// 1. I2C OLED DISPLAY CONFIGURATION (128x64 DUAL-COLOR YELLOW / BLUE)
// =====================================================================
// Hardware split on dual-color SSD1306 modules:
// - Top 16 px (Y = 0..15)  : Yellow band (Wi-Fi, RSSI, MQTT status, Battery)
// - Bottom 48 px (Y = 16..63): Blue band (GPS fix, REC ON/OFF, Temp, Speed)
#define SCREEN_WIDTH 128
#define SCREEN_HEIGHT 64
#define OLED_RESET -1       // The module has no separate reset pin
#define SCREEN_ADDRESS 0x3C // I2C address

Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, OLED_RESET);
bool oled_ok = false; // Stays false if the display does not answer; everything else still works

// Live telemetry state displayed on the OLED (updated from UART JSON & MQTT)
char current_gps_status = 'V';       // 'A' = Valid GPS Fix, 'V' = Searching
char current_temp_str[10]  = "--.-"; // Latest temperature measured by the Nano board (C)
char current_speed_str[10] = "--.-"; // Latest vehicle speed string (km/h), "--.-" = unknown
uint8_t current_battery    = 100;    // Battery percentage (25, 50, 75, 100)
bool current_rec_active    = false;  // True when Node-RED confirms REC ON

// "NO DATA" on the OLED when the Nano stops sending lines. 3 s is well above the 1.1 s pause
// the Nano (version 12 or later) makes while it recovers the GPS.
const uint32_t NANO_TIMEOUT_MS = 3000;
uint32_t last_line_ms = 0;  // millis() of the last valid JSON line
bool nano_data_ok = false;  // False at boot and after NANO_TIMEOUT_MS without lines

// =====================================================================
// 2. EEPROM PERSISTENCE, OTA SERVER & NON-BLOCKING COMMUNICATION STATE
// =====================================================================
#define EEPROM_SIZE 64          // Bytes reserved; Settings uses 48
#define EEPROM_MAGIC 0x4C414256 // "LABV": if this value is not found, the EEPROM was never written by us

// Settings kept in EEPROM. The Wi-Fi name and password are not here: the ESP8266 stores them itself.
struct Settings {
  uint32_t magic;
  char mqtt_server[40];
  uint16_t mqtt_port;
};

Settings config;
bool shouldSaveConfig = false; // Set by WiFiManager callback when user clicks Save

WiFiClient espClient;           // TCP connection...
PubSubClient client(espClient); // ...and the MQTT client that uses it

// Built-in port-80 Web Server + HTTP Firmware Updater (/update)
// Note: Stopped automatically before WiFiManager starts its port-80 Captive Portal
ESP8266WebServer otaServer(80);
ESP8266HTTPUpdateServer httpUpdater;

// Non-blocking UART RX line buffer (512B handles 5 Hz JSON frames without heap alloc)
char rx_buffer[512];
uint16_t rx_index = 0; // Characters of the current line received so far

// Runtime telemetry diagnostics & non-blocking timers
// (times come from millis(); subtracting two of them stays correct when millis() wraps after 49 days)
uint32_t total_lines_received = 0; // Valid lines since boot
uint32_t last_heartbeat = 0;       // Time of the last diagnostic message
uint32_t last_mqtt_retry = 0;      // Time of the last MQTT connection attempt
uint8_t mqtt_fail_count = 0;       // Failed attempts in a row, shown on the OLED as M:E#

// OTA runtime flags
bool ota_in_progress = false;      // An upload from PlatformIO is running: everything else stops
bool ota_services_started = false; // The web server and mDNS are running

// Timings:
// 30 MQTT failures in a row, at least 2s apart, give one minute or more to start the broker or to
// upload firmware before the setup portal opens
const uint8_t MAX_MQTT_FAILS       = 30;
const uint32_t MQTT_RETRY_INTERVAL = 2000;  // 2s between MQTT connection attempts
const uint32_t HEARTBEAT_INTERVAL  = 10000; // 10s MQTT debug heartbeat interval
const uint32_t IP_SPLASH_MS        = 2500;  // 2.5s OLED splash showing IP/mDNS after Wi-Fi link

// Forward declarations for clean C++/Arduino compilation order
void stopOtaServices();
void startOtaServices();
void updateTelemetryOLED();

// =====================================================================
// 3. OLED RENDERING HELPERS & ZERO-HEAP UART JSON PARSER
// =====================================================================

// Boot screen shown while attempting initial Wi-Fi STA connection
void showBootConnecting() {
  if (!oled_ok) return;
  display.clearDisplay();
  display.setTextSize(2);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(4, 24);
  display.print(F("Connecting"));
  display.display();
}

// Captive Portal screen shown when Wi-Fi/MQTT fails and AP setup mode opens
void showPortalScreen() {
  if (!oled_ok) return;
  display.clearDisplay();
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(0, 4);
  display.print(F("WiFi: AP Portal Mode"));
  display.drawLine(0, 15, 128, 15, SSD1306_WHITE);
  display.setCursor(0, 24);
  display.print(F("SSID: ESP-Telemetry-Setup"));
  display.setCursor(0, 40);
  display.print(F("IP:   192.168.4.1"));
  display.display();
}

// Post-connection splash screen (2.5s) displaying IP & mDNS host for wireless OTA
void showOtaReadyScreen() {
  if (!oled_ok) return;
  display.clearDisplay();
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);

  // Yellow top band (Y = 0..15)
  display.setCursor(0, 4);
  display.print(F("WiFi Connected"));
  display.drawLine(0, 15, 128, 15, SSD1306_WHITE);

  // Blue bottom band (Y = 16..63): IP, mDNS hostname, and Web OTA route
  display.setCursor(0, 22);
  display.print(F("IP: "));
  display.print(WiFi.localIP().toString());
  display.setCursor(0, 36);
  display.print(OTA_HOSTNAME);
  display.print(F(".local"));
  display.setCursor(0, 50);
  display.print(F("OTA: /update Ready"));
  display.display();
}

// Dedicated full-screen OTA progress bar shown during wireless flash upload
void showOtaProgressScreen(uint8_t pct) {
  if (!oled_ok) return;
  if (pct > 100) pct = 100;

  display.clearDisplay();
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);

  // Yellow top band
  display.setCursor(6, 4);
  display.print(F("OTA FIRMWARE UPDATE"));
  display.drawLine(0, 15, 128, 15, SSD1306_WHITE);

  // Blue bottom band: percentage label + 120x12 px bordered progress bar
  display.setCursor(26, 25);
  display.print(F("Progress: "));
  display.print(pct);
  display.print(F("%"));

  display.drawRect(4, 42, 120, 12, SSD1306_WHITE);
  uint8_t fill_w = (uint8_t)(((uint16_t)pct * 116U) / 100U);
  if (fill_w > 0) {
    display.fillRect(6, 44, fill_w, 8, SSD1306_WHITE);
  }
  display.display();
}

// Two-line status screen used on OTA completion or OTA error
void showOtaMessageScreen(const __FlashStringHelper* line1, const __FlashStringHelper* line2) {
  if (!oled_ok) return;
  display.clearDisplay();
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(6, 4);
  display.print(F("OTA FIRMWARE UPDATE"));
  display.drawLine(0, 15, 128, 15, SSD1306_WHITE);
  display.setCursor(4, 28);
  display.print(line1);
  display.setCursor(4, 44);
  display.print(line2);
  display.display();
}

// Draws 4 Wi-Fi signal bars in the yellow header (X: 57..67, Y: 3..12).
// RSSI is the received power in dBm: always negative, and closer to 0 is stronger.
// A bar that is not reached is drawn as a single dot.
void drawRSSIBars(int32_t rssi) {
  uint8_t bars = 0;
  if (rssi >= -60)      bars = 4;
  else if (rssi >= -70) bars = 3;
  else if (rssi >= -80) bars = 2;
  else if (rssi > -100) bars = 1;

  for (uint8_t b = 0; b < 4; b++) {
    uint8_t bar_h = (b + 1) * 2 + 2; // Bar heights: 4, 6, 8, 10 px
    uint8_t x = 57 + (b * 3);        // 2 px wide + 1 px spacing
    uint8_t y = 13 - bar_h;          // Bottom-aligned at Y = 13

    if (b < bars) {
      display.fillRect(x, y, 2, bar_h, SSD1306_WHITE);
    } else {
      display.drawPixel(x, 12, SSD1306_WHITE);
    }
  }
}

// Draws horizontal battery gauge in top-right yellow header (X: 104..126, Y: 3..12)
// The Nano only sends 25, 50, 75 or 100. Mapping: 1 bar <= 25%, 2 bars <= 50%, 3 bars <= 75%, 4 bars <= 100%
void drawBatteryIcon(uint8_t bat_pct) {
  display.drawRect(104, 3, 20, 10, SSD1306_WHITE);     // Main battery outline
  display.fillRect(124, 6, 2, 4, SSD1306_WHITE);       // Positive terminal tip

  uint8_t portions = 0;
  if (bat_pct == 0)         portions = 0;
  else if (bat_pct <= 25)   portions = 1;
  else if (bat_pct <= 50)   portions = 2;
  else if (bat_pct <= 75)   portions = 3;
  else                      portions = 4;

  // Four 3x6 px segments spaced by 1 px (X = 106, 110, 114, 118)
  for (uint8_t i = 0; i < portions; i++) {
    display.fillRect(106 + (i * 4), 5, 3, 6, SSD1306_WHITE);
  }
}

// Renders main 5 Hz telemetry screen:
// - Yellow Band (Y: 0..15): Wi-Fi status + RSSI bars + MQTT badge (M:OK/M:E#) + Battery icon
// - Blue Band   (Y: 16..63): GPS fix + REC ON/OFF badge + Temp + Speed
// The drawing functions only change a copy of the screen in RAM; display.display() sends it to the OLED.
void updateTelemetryOLED() {
  if (!oled_ok || ota_in_progress) return; // During an upload the screen shows the progress bar
  display.clearDisplay();

  // --- 1. YELLOW TOP STATUS BAR (0..15 px) ---
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(0, 4);

  if (WiFi.status() == WL_CONNECTED) {
    display.print(F("WiFi:Conn")); // 9 chars (54 px -> X: 0..53)
    drawRSSIBars(WiFi.RSSI());     // Signal bars (X: 57..67)

    // MQTT broker status badge (X: 71..101, safely left of Battery at X: 104)
    if (client.connected()) {
      display.setCursor(74, 4);
      display.print(F("M:OK"));
    } else {
      // Inverted warning box widens slightly when mqtt_fail_count >= 10 (2 digits)
      uint8_t box_x = (mqtt_fail_count >= 10) ? 71 : 72;
      uint8_t box_w = (mqtt_fail_count >= 10) ? 31 : 27;
      display.fillRect(box_x, 2, box_w, 11, SSD1306_WHITE);
      display.setTextColor(SSD1306_BLACK, SSD1306_WHITE);
      display.setCursor(box_x + 2, 4);
      display.print(F("M:E"));
      display.print(mqtt_fail_count);
      display.setTextColor(SSD1306_WHITE);
    }
  } else {
    display.print(F("WiFi:Wait"));
  }

  drawBatteryIcon(current_battery); // Top-right battery icon (X: 104..126)
  display.drawLine(0, 15, 128, 15, SSD1306_WHITE); // Yellow/Blue divider line

  // --- 2. BLUE TELEMETRY AREA (16..63 px) ---
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);

  // Line 1 (Y = 22): GPS Fix on left (X: 0..77) + REC ON/OFF on right (X: 84..125)
  display.setCursor(0, 22);
  if (!nano_data_ok) {
    display.print(F("NO DATA"));
  } else if (current_gps_status == 'A') {
    display.print(F("FIXED GPS"));
  } else {
    display.print(F("Searching GPS"));
  }

  // Recording state confirmed by Node-RED (not just the button): black text on a filled box when ON
  if (current_rec_active) {
    display.fillRect(84, 20, 42, 11, SSD1306_WHITE);
    display.setTextColor(SSD1306_BLACK, SSD1306_WHITE);
    display.setCursor(87, 22);
    display.print(F("REC ON"));
    display.setTextColor(SSD1306_WHITE);
  } else {
    display.setCursor(84, 22);
    display.print(F("REC OFF"));
  }

  // Line 2 (Y = 36): Temperature in degrees Celsius
  display.setCursor(0, 36);
  display.print(F("Temp : "));
  display.print(nano_data_ok ? current_temp_str : "--.-");
  display.print(F(" "));
  display.cp437(true);
  display.write(248); // CP437 degree symbol
  display.print(F("C"));

  // Line 3 (Y = 50): Vehicle speed in km/h
  display.setCursor(0, 50);
  display.print(F("Speed: "));
  display.print(nano_data_ok ? current_speed_str : "--.-");
  display.print(F(" km/h"));

  display.display();
}

// Reads "status", "temp", "speed" and "battery_life" directly out of the JSON line.
// Only four fields are needed, so searching for their names is enough and avoids a JSON library.
// It also creates no String objects: allocating memory 5 times per second would fragment the small heap.
// A field that is missing keeps its previous value.
void parseFieldsForOLED(const char* json) {
  // 1. Extract "status":"X"
  const char* p_status = strstr(json, "\"status\":\"");
  if (p_status != nullptr) {
    current_gps_status = p_status[10]; // First character after "status":" (10 characters)
  }

  // 2. Extract "temp":XX.X
  const char* p_temp = strstr(json, "\"temp\":");
  if (p_temp != nullptr) {
    p_temp += 7; // Skip "temp":
    uint8_t i = 0;
    while (*p_temp != '\0' && *p_temp != ',' && *p_temp != '}' && *p_temp != ' ' && i < (sizeof(current_temp_str) - 1)) {
      current_temp_str[i++] = *p_temp++;
    }
    current_temp_str[i] = '\0';
  }

  // 3. Extract "speed":"XX.X"
  const char* p_speed = strstr(json, "\"speed\":\"");
  if (p_speed != nullptr) {
    p_speed += 9; // Skip "speed":" including the opening quote
    uint8_t i = 0;
    while (*p_speed != '\0' && *p_speed != '\"' && *p_speed != ',' && i < (sizeof(current_speed_str) - 1)) {
      current_speed_str[i++] = *p_speed++;
    }
    current_speed_str[i] = '\0';
    if (i == 0) {
      strcpy(current_speed_str, "--.-"); // Empty speed: the Nano has no GPS fix
    }
  }

  // 4. Extract "battery_life":XX
  const char* p_bat = strstr(json, "\"battery_life\":");
  if (p_bat != nullptr) {
    p_bat += 15; // Skip "battery_life":
    int val = atoi(p_bat);
    if (val >= 0 && val <= 100) {
      current_battery = (uint8_t)val;
    }
  }
}

// =====================================================================
// 4. MQTT CALLBACK (NODE-RED -> ESP8266 RECORDING STATE)
// =====================================================================

// Triggered whenever Node-RED publishes to subscribed topics (isep/labsis/rec_status).
// The trip can be started with the button on the Nano or on the dashboard, and Node-RED decides.
// Showing its answer, instead of the button, means "REC ON" only appears if it is really recording.
void mqttCallback(char* topic, byte* payload, unsigned int length) {
  if (strcmp(topic, topic_rec_status) == 0 && length > 0) {
    bool next_rec = (payload[0] == '1'); // The payload is not '\0'-terminated, so read one byte only
    if (next_rec != current_rec_active) {
      current_rec_active = next_rec;
      updateTelemetryOLED();
    }
  }
}

// =====================================================================
// 5. WIRELESS OTA SERVICES (ArduinoOTA + HTTP /update + mDNS)
// =====================================================================
// Two ways to upload firmware, both with a password and only from the same network:
//   - PlatformIO:  pio run -e ota -t upload   (shows the progress bar on the OLED)
//   - Browser:     http://<IP>/update         (works without PlatformIO; no progress bar)
// The new program is written next to the running one and only replaces it, at the next restart,
// if the whole file arrived. A failed upload leaves the old firmware working.

// Stops port-80 Web OTA and mDNS cleanly so WiFiManager Captive Portal can bind port 80 safely.
void stopOtaServices() {
  if (ota_services_started) {
    otaServer.stop();
    MDNS.end();
    ota_services_started = false;
  }
}

// Serves a lightweight status landing page at http://<IP>/ with a direct link to /update
void handleRootHttp() {
  String html = F("<!DOCTYPE html><html><head><meta charset='utf-8'>"
                  "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                  "<title>LABSIS ESP8266 Telemetry</title>"
                  "<style>body{font-family:sans-serif;background:#0f172a;color:#e2e8f0;padding:24px;}"
                  "a.btn{display:inline-block;margin-top:14px;padding:12px 18px;background:#2563eb;"
                  "color:#fff;text-decoration:none;border-radius:6px;font-weight:700;}</style></head><body>"
                  "<h2>LABSIS Telemetry Bridge (ESP8266)</h2>");
  html += F("<p><b>Hostname:</b> ");
  html += OTA_HOSTNAME;
  html += F(".local</p><p><b>IP:</b> ");
  html += WiFi.localIP().toString();
  html += F("</p><p><b>Wi-Fi RSSI:</b> ");
  html += String(WiFi.RSSI());
  html += F(" dBm</p><p><b>MQTT:</b> ");
  html += client.connected() ? F("Connected") : F("Reconnecting");
  html += F("</p><p><b>Recording:</b> ");
  html += current_rec_active ? F("REC ON") : F("REC OFF");
  html += F("</p><a class='btn' href='/update'>Upload New Firmware (.bin)</a></body></html>");
  otaServer.send(200, "text/html", html);
}

// Initializes ArduinoOTA (PlatformIO espota), HTTP /update fallback, and mDNS,
// then displays the IP/hostname splash for 2.5s while already servicing OTA requests.
void startOtaServices() {
  static uint8_t last_ota_pct = 255;

  // What to do when an upload starts, advances, ends or fails
  ArduinoOTA.setHostname(OTA_HOSTNAME);
  ArduinoOTA.setPassword(OTA_PASSWORD);

  ArduinoOTA.onStart([]() {
    ota_in_progress = true;
    last_ota_pct = 255;
    // Free sockets/buffers so wireless flash write has maximum stability
    if (client.connected()) {
      client.disconnect();
    }
    otaServer.stop();
    showOtaProgressScreen(0);
  });

  ArduinoOTA.onProgress([](unsigned int progress, unsigned int total) {
    uint8_t pct = (total > 0) ? (uint8_t)((progress * 100U) / total) : 0;
    // Redraw OLED only every 5% (and at 100%) to keep I2C from slowing down flash writes
    if (last_ota_pct == 255 || pct == 100 || (pct >= last_ota_pct + 5)) {
      last_ota_pct = pct;
      showOtaProgressScreen(pct);
    }
  });

  // The library restarts the ESP8266 after this function
  ArduinoOTA.onEnd([]() {
    showOtaMessageScreen(F("OTA Complete!"), F("Rebooting ESP..."));
    delay(500);
  });

  // Show the error for 1.5s and go back to normal operation with the current firmware
  ArduinoOTA.onError([](ota_error_t error) {
    ota_in_progress = false;
    (void)error;
    showOtaMessageScreen(F("OTA Upload Failed"), F("Check WiFi / Auth"));
    delay(1500);
    otaServer.begin();
    updateTelemetryOLED();
  });

  ArduinoOTA.begin();

  // Register HTTP "/" status page and password-protected "/update" upload form
  otaServer.on("/", HTTP_GET, handleRootHttp);
  httpUpdater.setup(&otaServer, "/update", OTA_USER, OTA_PASSWORD);
  otaServer.begin();

  if (MDNS.begin(OTA_HOSTNAME)) {
    MDNS.addService("http", "tcp", 80);
  }

  ota_services_started = true;

  // Show IP & esp-telemetry.local for 2.5s while remaining responsive to OTA
  showOtaReadyScreen();
  uint32_t splash_start = millis();
  while ((millis() - splash_start) < IP_SPLASH_MS) {
    ArduinoOTA.handle();
    if (ota_in_progress) return;
    otaServer.handleClient();
    MDNS.update();
    yield();
  }
  updateTelemetryOLED();
}

// =====================================================================
// 6. EEPROM PERSISTENCE & WI-FI PROVISIONING PORTAL
// =====================================================================

// Called by WiFiManager when the user clicks Save in the portal
void saveConfigCallback() {
  shouldSaveConfig = true;
}

// Writes the settings to EEPROM; commit() is what really saves them to Flash
void saveSettings() {
  config.magic = EEPROM_MAGIC;
  EEPROM.put(0, config);
  EEPROM.commit();
}

// Restores the default MQTT broker written at the top of this file
void resetToDefaultSettings() {
  config.magic = EEPROM_MAGIC;
  strncpy(config.mqtt_server, DEFAULT_MQTT_SERVER, sizeof(config.mqtt_server) - 1);
  config.mqtt_server[sizeof(config.mqtt_server) - 1] = '\0';
  config.mqtt_port = DEFAULT_MQTT_PORT;
  saveSettings();
}

// Reads the settings at boot, or creates them the first time
void loadSettings() {
  EEPROM.begin(EEPROM_SIZE);
  Settings temp;
  EEPROM.get(0, temp);

  if (temp.magic == EEPROM_MAGIC) {
    config = temp;
  } else {
    // First boot after flash erase: write hardcoded hotspot & broker defaults to EEPROM
    resetToDefaultSettings();
  }
}

// Waits for the Wi-Fi connection; returns false if it takes longer than timeout_ms.
// delay() also lets the Wi-Fi code of the ESP8266 run, so this wait does not trigger the watchdog.
bool waitForWiFi(uint32_t timeout_ms) {
  uint32_t start = millis();
  while (WiFi.status() != WL_CONNECTED && (millis() - start) < timeout_ms) {
    delay(250);
  }
  return (WiFi.status() == WL_CONNECTED);
}

// Connects using stored Flash Wi-Fi (or defaults) with 20s timeout; falls back to
// WiFiManager Captive Portal ("ESP-Telemetry-Setup") if Wi-Fi fails or forcePortal == true.
// In the portal the ESP8266 is its own Wi-Fi network: connect a phone to it and a page opens to choose
// the network and the broker, without a computer. While it is open (up to 3 min) no data is forwarded.
void startWiFiManagerPortal(bool forcePortal) {
  WiFi.mode(WIFI_STA);
  WiFi.persistent(true); // Persist Wi-Fi credentials across reboots
  WiFi.hostname(OTA_HOSTNAME);

  if (!forcePortal) {
    showBootConnecting();

    if (WiFi.SSID().length() > 0) {
      WiFi.begin(); // Reconnect with stored credentials
      if (waitForWiFi(20000)) {
        client.setServer(config.mqtt_server, config.mqtt_port);
        return;
      }
    } else {
      // Blank Flash: try hardcoded hotspot credentials for 20s
      WiFi.begin(DEFAULT_SSID, DEFAULT_PASSWORD);
      if (waitForWiFi(20000)) {
        client.setServer(config.mqtt_server, config.mqtt_port);
        return;
      }
    }
  }

  // Two servers cannot share port 80:
  // Stop port-80 Web OTA before WiFiManager binds port 80 for Captive Portal
  stopOtaServices();
  showPortalScreen();

  WiFiManager wm;
  wm.setDebugOutput(false); // Prevent Serial debug output from corrupting Nano UART link
  wm.setSaveConfigCallback(saveConfigCallback);
  wm.setConfigPortalTimeout(180); // Close after 3 min, so the ESP8266 tries again by itself
  wm.setBreakAfterConfig(true); // Allow clicking Save with empty SSID/Pass for default reset

  char port_str[6];
  snprintf(port_str, sizeof(port_str), "%u", config.mqtt_port);

  // Extra fields of the setup page: broker address, port and "return to default"
  WiFiManagerParameter custom_mqtt_server("server", "MQTT Broker IP", config.mqtt_server, 40);
  WiFiManagerParameter custom_mqtt_port("port", "MQTT Port", port_str, 6);
  WiFiManagerParameter custom_reset_default(
    "reset_def",
    "Return to Default (<SSID>)",
    "1", 2,
    "type=\"checkbox\" style=\"width:auto; display:inline-block; margin-right:8px;\"",
    WFM_LABEL_AFTER
  );
  WiFiManagerParameter custom_hint(
    "<p style=\"font-size:12px;color:#666;margin-top:2px;\">"
    "Note: To restore default credentials, check the box above and click Save (SSID/Password can stay blank)."
    "</p>"
  );

  wm.addParameter(&custom_mqtt_server);
  wm.addParameter(&custom_mqtt_port);
  wm.addParameter(&custom_reset_default);
  wm.addParameter(&custom_hint);

  // Blocks here until the user clicks Save or the 3 minutes end
  shouldSaveConfig = false;
  wm.startConfigPortal("ESP-Telemetry-Setup");

  if (shouldSaveConfig) {
    // Checkbox marked: go back to the default network and broker, then restart
    if (strncmp(custom_reset_default.getValue(), "1", 1) == 0) {
      resetToDefaultSettings();
      WiFi.mode(WIFI_STA);
      WiFi.persistent(true);
      WiFi.begin(DEFAULT_SSID, DEFAULT_PASSWORD);
      delay(500);
      ESP.restart();
    } else {
      // Otherwise save the broker typed by the user; an invalid port becomes the default one
      strncpy(config.mqtt_server, custom_mqtt_server.getValue(), sizeof(config.mqtt_server) - 1);
      config.mqtt_server[sizeof(config.mqtt_server) - 1] = '\0';

      int parsed_port = atoi(custom_mqtt_port.getValue());
      config.mqtt_port = (parsed_port > 0 && parsed_port <= 65535) ? parsed_port : DEFAULT_MQTT_PORT;
      saveSettings();
    }
  }

  // Still no Wi-Fi: restart and try the whole sequence again
  if (WiFi.status() != WL_CONNECTED) {
    ESP.restart();
  }

  client.setServer(config.mqtt_server, config.mqtt_port);

  // Flush any partial UART frames accumulated while the portal blocked
  while (Serial.available()) {
    Serial.read();
  }
  rx_index = 0;
  last_line_ms = millis(); // Lines dropped here do not count as a silent Nano
}

// =====================================================================
// 7. MQTT CONNECTION MANAGER (RECONNECTS WITHOUT STOPPING THE OTA SERVICES)
// =====================================================================

// Call once per loop pass. If the broker is offline it makes one attempt every 2s and returns in between,
// so ArduinoOTA and /update stay reachable. A single attempt can still take a few seconds when the
// broker's computer does not answer at all; lines that do not fit the serial buffer are lost meanwhile.
// Returns true when MQTT is connected and ready to publish/subscribe.
bool handleMqttConnection() {
  // 1. Recover Wi-Fi first if the wireless link dropped (blocks up to 20s, then opens the portal)
  if (WiFi.status() != WL_CONNECTED) {
    current_rec_active = false;
    stopOtaServices();
    startWiFiManagerPortal(false);
    startOtaServices();
    last_mqtt_retry = millis() - MQTT_RETRY_INTERVAL; // Retry MQTT immediately on next pass
    return false;
  }

  // 2. Fast path: MQTT already connected
  if (client.connected()) {
    return true;
  }

  // Clear REC ON indicator while disconnected so OLED never shows stale recording state
  current_rec_active = false;

  // 3. Rate-limit connection attempts to every 2 seconds without calling delay()
  uint32_t now = millis();
  if ((now - last_mqtt_retry) < MQTT_RETRY_INTERVAL) {
    return false;
  }
  last_mqtt_retry = now;

  // The chip number makes the name unique: the broker disconnects clients with repeated names
  String clientId = "ESP-Telemetry-" + String(ESP.getChipId(), HEX);

  // The "OFFLINE" message is the Last Will and Testament: the broker keeps it and publishes it by itself
  // if this connection is lost, so Node-RED also notices a power cut
  if (client.connect(clientId.c_str(), topic_debug, 0, true, "{\"status\":\"OFFLINE\"}")) {
    mqtt_fail_count = 0;

    // Announce that we are online, and where to find the web page
    char connectMsg[160];
    snprintf(connectMsg, sizeof(connectMsg),
             "{\"status\":\"ONLINE\",\"ip\":\"%s\",\"hostname\":\"%s.local\",\"broker\":\"%s\"}",
             WiFi.localIP().toString().c_str(), OTA_HOSTNAME, config.mqtt_server);
    client.publish(topic_debug, connectMsg, true);
    client.subscribe(topic_rec_status); // Immediately receives retained REC ON/OFF state

    updateTelemetryOLED();

    // Flush stale UART bytes accumulated during brief broker reconnect
    while (Serial.available()) {
      Serial.read();
    }
    rx_index = 0;
    last_line_ms = millis(); // Lines dropped here do not count as a silent Nano
    return true;
  }

  // Connection failed: increment counter and update M:E# badge on OLED
  mqtt_fail_count++;
  updateTelemetryOLED();

  // After ~60s (30 failures), assume broker IP may have changed -> open Captive Portal
  if (mqtt_fail_count >= MAX_MQTT_FAILS) {
    mqtt_fail_count = 0;
    startWiFiManagerPortal(true);
    startOtaServices();
  }
  return false;
}

// =====================================================================
// 8. SETUP & MAIN NON-BLOCKING LOOP (5 Hz UART + MQTT + DUAL OTA)
// =====================================================================

// Runs once at power-on
void setup() {
  // The Nano never waits for us, so the RX buffer must hold what arrives while we do something else:
  // 1024B is about 89 ms of continuous data, and one OLED refresh takes about 25 ms.
  // Expand UART RX RAM buffer to 1024B and swap pins to GPIO15(TX=D8) / GPIO13(RX=D7)
  // to stay isolated from USB-Serial adapter noise while talking to ATmega328P at 115200 bps.
  Serial.setRxBufferSize(1024);
  Serial.begin(115200);
  Serial.swap();

  // Initialize I2C on D2 (SDA = GPIO4) and D1 (SCL = GPIO5) at 400 kHz Fast Mode.
  // One refresh sends the whole screen: 1024 bytes x 9 bits / 400 kHz = about 25 ms
  Wire.begin(4, 5);
  Wire.setClock(400000);

  if (display.begin(SSD1306_SWITCHCAPVCC, SCREEN_ADDRESS)) {
    oled_ok = true;
    showBootConnecting();
  }

  // Ask TCP to send each line at once instead of grouping small packets (Nagle's algorithm)
  espClient.setNoDelay(true);

  loadSettings();
  // The default MQTT buffer (256 bytes) is too small for our lines. Each message also needs 5 + 2 bytes
  // and the topic name (24), so the longest line that fits in 512 is 481 characters.
  // The longest possible line of the Nano (version 13, with "lux") has 466.
  client.setBufferSize(512);
  client.setCallback(mqttCallback);

  // Connect to Wi-Fi (or open portal if unreachable), then start ArduinoOTA + /update server
  startWiFiManagerPortal(false);
  startOtaServices();
}

// Runs forever. Each pass is short, so no task has to wait long for its turn
void loop() {
  // 1. Always service wireless OTA & mDNS first; pause telemetry/MQTT during active flash write
  ArduinoOTA.handle();
  if (ota_in_progress) {
    return;
  }
  otaServer.handleClient();
  MDNS.update();

  // 2. Maintain MQTT link non-blockingly and process incoming subscriptions (rec_status)
  bool mqtt_ok = handleMqttConnection();
  if (mqtt_ok) {
    client.loop();
  }

  // 3. Build lines from the received characters; a line ends with '\n'.
  //    Drain UART RX continuously so rx_buffer never overflows and OLED updates at 5 Hz
  //    even if MQTT is temporarily offline.
  while (Serial.available() > 0) {
    char c = (char)Serial.read();

    if (c == '\n') {
      rx_buffer[rx_index] = '\0';

      // Strip trailing '\r' if present
      if (rx_index > 0 && rx_buffer[rx_index - 1] == '\r') {
        rx_index--;
        rx_buffer[rx_index] = '\0';
      }

      // Accept only framed JSON objects "{...}"
      if (rx_index > 1 && rx_buffer[0] == '{' && rx_buffer[rx_index - 1] == '}') {
        total_lines_received++;

        // Forward the line unchanged; if that fails (e.g. line too long), report it on the debug topic
        if (mqtt_ok && !client.publish(topic_telemetry, rx_buffer)) {
          char err[64];
          snprintf(err, sizeof(err), "{\"error\":\"PUBLISH_FAILED\",\"payload_len\":%u}", rx_index);
          client.publish(topic_debug, err);
        }

        last_line_ms = millis();
        nano_data_ok = true;
        parseFieldsForOLED(rx_buffer);
        updateTelemetryOLED();
      }
      rx_index = 0;
    } else if (rx_index < sizeof(rx_buffer) - 1) {
      // Discard non-JSON startup text/binary bytes until opening '{' arrives
      if (rx_index > 0 || c == '{') {
        rx_buffer[rx_index++] = c;
      }
    } else {
      // Safety reset if a malformed line exceeds 511 bytes
      rx_index = 0;
    }
  }

  // 4. Replace old values with "NO DATA" when the Nano stops sending
  if (nano_data_ok && (millis() - last_line_ms) >= NANO_TIMEOUT_MS) {
    nano_data_ok = false;
    updateTelemetryOLED();
  }

  // 5. Publish periodic 10s heartbeat to MQTT debug topic when connected
  uint32_t now = millis();
  if (mqtt_ok && (now - last_heartbeat >= HEARTBEAT_INTERVAL)) {
    last_heartbeat = now;
    char hb[96];
    snprintf(hb, sizeof(hb), "{\"heartbeat_s\":%u,\"lines_rx\":%u,\"rssi_dbm\":%d}",
             now / 1000, total_lines_received, WiFi.RSSI());
    client.publish(topic_debug, hb);
  }
}