// Host-side test of include/telemetry_logic.h (runs on the PC, no board needed).
// From the project folder:
//   gcc -std=c11 -Wall -Wextra -Iinclude test/test_logic/test_logic.c -o test_logic.exe
//   ./test_logic.exe
#include "telemetry_logic.h"

#define ESP_RX_MAX_CHARS 511       // rx_buffer[512] in the ESP8266, one byte kept for '\0'
#define ESP_MQTT_MAX_PAYLOAD 481   // PubSubClient buffer 512 - 5 (header) - 2 - 24 (topic name)
#define TX_BYTES_PER_SECOND 11764UL // 117647 bps, 10 bits per byte

static int failures = 0;

#define CHECK(cond)                                      \
  do                                                     \
  {                                                      \
    if (!(cond))                                         \
    {                                                    \
      printf("FAIL line %d: %s\n", __LINE__, #cond);     \
      failures++;                                        \
    }                                                    \
  } while (0)

static void check_speed(const char *knots, const char *kmh)
{
  char speed[SPEED_BUF_SIZE];
  strncpy(speed, knots, SPEED_BUF_SIZE - 1);
  speed[SPEED_BUF_SIZE - 1] = '\0';
  format_speed_kmh(speed);
  if (strcmp(speed, kmh) != 0)
  {
    printf("FAIL speed \"%s\": got \"%s\", expected \"%s\"\n", knots, speed, kmh);
    failures++;
  }
}

static void test_speed(void)
{
  check_speed("12.345", "22.863");   // 22.86294 rounded
  check_speed("1", "1.852");
  check_speed("5.", "9.260");
  check_speed("022.4", "41.485");
  check_speed("0.004", "0.000");     // Standstill filter
  check_speed("0.647", "0.000");     // 1.198 km/h
  check_speed("0.648", "1.200");     // 1.200 km/h
  check_speed("10.005", "18.529");   // Leading zeros in the decimals
  check_speed("12.3456", "22.863");  // Only 3 decimals of a knot are used
  check_speed("999.999", "1851.998"); // Largest accepted value
  check_speed("1000.0", "");
  check_speed("99999999", "");
  check_speed("", "");
  check_speed(".", "");
  check_speed("-3.0", "");
  check_speed("1x.0", "");
}

static void check_lux(uint8_t known, uint16_t raw, const char *expected)
{
  char lux[LUX_BUF_SIZE];
  format_lux(lux, known, raw);
  if (strcmp(lux, expected) != 0)
  {
    printf("FAIL lux raw %u: got \"%s\", expected \"%s\"\n", (unsigned)raw, lux, expected);
    failures++;
  }
}

static void test_lux(void)
{
  check_lux(1, 0, ",\"lux\":0");          // Darkness is a real value...
  check_lux(0, 0, "");                    // ...a missing sensor is not
  check_lux(0, 1200, "");
  check_lux(1, 1, ",\"lux\":1");          // 0.83 lux
  check_lux(1, 120, ",\"lux\":100");
  check_lux(1, 33680, ",\"lux\":28067");  // Datasheet example (0x8390): 28067 lux
  check_lux(1, 65535, ",\"lux\":54613");  // Sensor maximum, the longest value
}

static void test_checksum(void)
{
  CHECK(nmea_checksum_ok("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6A"));
  CHECK(nmea_checksum_ok("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6a"));
  CHECK(!nmea_checksum_ok("$GPRMC,123519,A,4807.039,N,01131.000,E,022.4,084.4,230394,003.1,W*6A"));
  CHECK(!nmea_checksum_ok("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W"));
  CHECK(!nmea_checksum_ok("$GPRMC,123519,A,4807.038,N,01131.000,E,022.4,084.4,230394,003.1,W*6"));
  CHECK(!nmea_checksum_ok("$GPRMC,123519,A*"));
  CHECK(!nmea_checksum_ok("GPRMC*00"));
  CHECK(!nmea_checksum_ok(""));
}

static void test_report_due(void)
{
  // No GPS at all: 200 ms
  CHECK(!report_due(199, 0, UINT32_MAX));
  CHECK(report_due(200, 0, UINT32_MAX));
  // GPS talking, next RMC late: wait up to 250 ms
  CHECK(!report_due(200, 0, 200));
  CHECK(!report_due(249, 0, 249));
  CHECK(report_due(250, 0, 250));
  // GPS silent: back to 200 ms
  CHECK(report_due(200, 0, GPS_ALIVE_MS));
  // New fix: at once, but never closer than REPORT_MIN_GAP_MS to the previous report
  CHECK(report_due(200, 1, 0));
  CHECK(report_due(100, 1, 0));
  CHECK(!report_due(99, 1, 0));
  CHECK(!report_due(5, 1, 0));
}

// Runs the decision ms by ms against a list of RMC arrival times, as the main loop does
static void run_timeline(const char *name, const uint32_t *rmc, int n_rmc, uint32_t end_ms,
                         uint32_t min_reports, uint32_t max_repeats)
{
  uint32_t last_report = 0, last_rmc = 0, reports = 0, repeats = 0;
  uint32_t max_gap = 0, min_gap = UINT32_MAX;
  uint8_t seen = 0, pending = 0;
  int next = 0, fix = 0, reported_fix = 0;

  for (uint32_t t = 1; t <= end_ms; t++)
  {
    if (next < n_rmc && rmc[next] == t)
    {
      next++;
      fix++;
      last_rmc = t;
      seen = 1;
      pending = 1;
    }
    if (report_due(t - last_report, pending, seen ? t - last_rmc : UINT32_MAX))
    {
      uint32_t gap = t - last_report;
      if (gap > max_gap)
        max_gap = gap;
      if (gap < min_gap)
        min_gap = gap;
      // A repeat is a second report of a fix while the GPS still counts as talking
      if (seen && fix == reported_fix && t - last_rmc < GPS_ALIVE_MS)
        repeats++;
      reported_fix = fix;
      last_report = t;
      pending = 0;
      reports++;
    }
  }
  printf("  %-28s reports=%lu gap=%lu..%lu ms repeats=%lu\n", name, (unsigned long)reports,
         (unsigned long)min_gap, (unsigned long)max_gap, (unsigned long)repeats);
  CHECK(max_gap <= REPORT_MAX_GAP_MS);
  CHECK(min_gap >= REPORT_MIN_GAP_MS);
  CHECK(reports >= min_reports);
  CHECK(repeats <= max_repeats);
}

static void test_timelines(void)
{
  uint32_t rmc[100] = {0};
  int i;

  run_timeline("no GPS", rmc, 0, 10000, 50, 0);

  for (i = 0; i < 50; i++)
    rmc[i] = 137 + 200UL * i;
  run_timeline("steady 5 Hz", rmc, 50, 9937, 50, 0);

  for (i = 0; i < 50; i++)
    rmc[i] = 137 + 200UL * i + (uint32_t)((i * 17) % 41) - 20; // +-20 ms jitter
  run_timeline("5 Hz with 20 ms jitter", rmc, 50, 9900, 49, 0);

  int n = 0;
  for (i = 0; i < 50; i++)
    if (i != 20)
      rmc[n++] = 137 + 200UL * i;
  run_timeline("one RMC lost", rmc, n, 9937, 49, 1);

  for (i = 0; i < 20; i++)
    rmc[i] = 137 + 200UL * i;
  run_timeline("GPS unplugged at 4 s", rmc, 20, 10000, 49, 1);
}

// ---------------------------------------------------------------- GPS recovery
#define N_CMDS 10

typedef struct
{
  GpsRecovery r;
  uint32_t t, last_report;
  uint32_t probes, commands, held_ms, max_gap;
  uint32_t first_probe_at, last_probe_at;
} RecSim;

static void rec_start(RecSim *s)
{
  memset(s, 0, sizeof(*s));
  gps_rec_init(&s->r, 0);
}

// Runs 'ms' milliseconds as the main loop does: reports every 200 ms (unless held), a sentence of the
// given type every 'period' ms (0 = none) and, if 'bytes', unreadable bytes once a second
static void rec_run(RecSim *s, uint32_t ms, const char *type, uint32_t period, uint8_t bytes)
{
  for (uint32_t end = s->t + ms; s->t < end;)
  {
    s->t++;
    if (period && s->t % period == 0)
    {
      gps_rec_byte(&s->r, s->t);
      gps_rec_sentence(&s->r, s->t, type);
    }
    if (bytes && s->t % 1000 == 500)
      gps_rec_byte(&s->r, s->t);

    uint8_t action = gps_rec_next(&s->r, s->t, s->t - s->last_report, 1);
    if (action == GPS_ACT_PROBE)
    {
      CHECK(s->t - s->last_report >= GPS_QUIET_MS);
      s->probes++;
      if (!s->first_probe_at)
        s->first_probe_at = s->t;
      s->last_probe_at = s->t;
      gps_rec_probe_done(&s->r, s->t);
    }
    if (action == GPS_ACT_COMMAND)
    {
      CHECK(s->t - s->last_report >= 50 && s->t - s->last_report < 100);
      s->commands++;
      gps_rec_command_done(&s->r, s->t, N_CMDS);
    }

    if (s->r.quiet)
      s->held_ms++;
    else if (s->t - s->last_report >= REPORT_PERIOD_MS)
    {
      if (s->t - s->last_report > s->max_gap)
        s->max_gap = s->t - s->last_report;
      s->last_report = s->t;
    }
  }
}

static void test_recovery_quiet_gps(void)
{
  RecSim s;

  // Healthy GPS, then a tunnel (RMC with status V keeps coming): nothing happens
  rec_start(&s);
  rec_run(&s, 60000, "RMC", 200, 0);
  CHECK(s.probes == 0 && s.commands == 0 && s.held_ms == 0);

  // One sentence lost now and then is not a slow GPS
  rec_start(&s);
  for (int i = 0; i < 20; i++)
  {
    rec_run(&s, 1000, "RMC", 200, 0);
    rec_run(&s, 200, "", 0, 0);
  }
  CHECK(s.commands == 0);

  // GPS unplugged (no bytes at all): reports are never held, and it is configured when it returns
  rec_start(&s);
  rec_run(&s, 5000, "RMC", 200, 0);
  rec_run(&s, 60000, "", 0, 0);
  CHECK(s.probes == 0 && s.held_ms == 0 && s.max_gap <= REPORT_MAX_GAP_MS);
  rec_run(&s, 10000, "RMC", 200, 0);
  CHECK(s.commands == N_CMDS && !s.r.need_cfg);
}

static void test_recovery_wrong_baud(void)
{
  RecSim s;

  // Back at 9600 bps: unreadable bytes, no sentences
  rec_start(&s);
  rec_run(&s, 5000, "RMC", 200, 0);
  rec_run(&s, 4600, "", 0, 1);
  CHECK(s.probes == 1);
  CHECK(s.first_probe_at >= 5000 + GPS_SILENT_MS - 200 && s.first_probe_at <= 5000 + GPS_SILENT_MS + 1700);
  CHECK(s.held_ms > 800 && s.held_ms < 1200);

  // The packet was not taken: try again, but not more often than the interval
  rec_run(&s, 25000, "", 0, 1);
  CHECK(s.probes >= 2 && s.probes <= 4);

  // It switches to 115200 and talks with its defaults: all commands are sent, then nothing more
  uint32_t probes = s.probes;
  rec_run(&s, 4000, "GGA", 1000, 0);
  CHECK(s.commands == N_CMDS && s.probes == probes);
  rec_run(&s, 20000, "RMC", 200, 0);
  CHECK(s.commands == N_CMDS);

  // The GPS comes back while the reports are on hold: the hold is dropped
  rec_start(&s);
  rec_run(&s, 3400, "", 0, 1);
  CHECK(s.r.quiet);
  rec_run(&s, 100, "RMC", 50, 0);
  CHECK(!s.r.quiet && s.probes == 0);
}

static void test_recovery_unconfigured_gps(void)
{
  RecSim s;

  // Talking at 115200 with a sentence that should be off
  rec_start(&s);
  rec_run(&s, 5000, "RMC", 200, 0);
  rec_run(&s, 1000, "GSV", 1000, 0);
  CHECK(s.r.need_cfg);
  rec_run(&s, 3000, "RMC", 200, 0);
  CHECK(s.commands == N_CMDS && !s.r.need_cfg);
  // Leftovers right after configuring are ignored; later ones start a new configuration
  rec_run(&s, 500, "GSV", 500, 0);
  CHECK(!s.r.need_cfg);

  // Talking at 1 Hz only (rate command lost): configured again, without reports on hold
  rec_start(&s);
  rec_run(&s, 8000, "RMC", 1000, 0);
  CHECK(s.commands >= 1 && s.held_ms == 0);

  // $GPTXT messages are only a sign of life
  rec_start(&s);
  rec_run(&s, 30000, "TXT", 1000, 0);
  CHECK(s.commands == 0 && s.probes == 0);
}

// Widest value of every field: its full buffer for strings, its type limit for numbers
static void test_line_length(void)
{
  char line[1024];
  int len = snprintf(line, sizeof(line), REPORT_JSON_FMT,
                     65535U,
                     "2079-12-31 23:59:59.999",
                     "A",
                     "123456789012345", "N", "123456789012345", "W", // lat/lon buffers: 15 chars
                     "123456789",                                    // speed buffer: 9 chars
                     "1234567",                                      // course buffer: 7 chars
                     255U,
                     "-", 3276U, 8U,
                     100U, 1U, 255U,
                     -32768, -32768, -32768,
                     "-", 999L, 2U, "-", 999L, 2U, "-", 999L, 2U,
                     ",\"lux\":54613");
  int payload = len - 1; // The ESP8266 drops the '\n'

  printf("  worst-case line: %d characters + '\\n' (TX_BUF_SIZE %d, MQTT payload limit %d)\n",
         payload, TX_BUF_SIZE, ESP_MQTT_MAX_PAYLOAD);
  printf("  worst-case TX time: %lu ms\n", (unsigned long)len * 1000UL / TX_BYTES_PER_SECOND);
  CHECK(line[len - 1] == '\n' && line[len - 2] == '}');
  CHECK(len < TX_BUF_SIZE); // Room for '\0'
  CHECK(payload <= ESP_RX_MAX_CHARS);
  CHECK(payload <= ESP_MQTT_MAX_PAYLOAD - 12); // Margin
  CHECK((unsigned long)len * 1000UL / TX_BYTES_PER_SECOND < REPORT_MIN_GAP_MS / 2);
}

int main(void)
{
  test_speed();
  test_lux();
  test_checksum();
  test_report_due();
  test_timelines();
  test_line_length();
  test_recovery_quiet_gps();
  test_recovery_wrong_baud();
  test_recovery_unconfigured_gps();
  printf(failures ? "%d check(s) FAILED\n" : "All checks passed\n", failures);
  return failures != 0;
}
