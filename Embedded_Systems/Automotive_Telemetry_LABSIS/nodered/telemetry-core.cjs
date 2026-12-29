/* Made by "npm run build:debrief" in github.com/daniel-af25/telemetry-sim, commit e676e8fe0a, with one change that
exists only here: a stop of the GPS time of up to 60 s keeps the score (see isBridged and isStale). Scoring v2.3.
If you build this file again, add that change again. */
Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
// src/core/csvUtils.ts
/**
* RFC 4180 utilities for safe CSV line parsing and serialization.
* Reused in `parser.ts` and `vehicleCatalog.ts`.
*
* Related tests:
*   npx vitest run test/parser.test.ts test/vehicleCatalog.test.ts
*/
/**
* Splits a single CSV line into fields using `delimiter`, respecting
* double-quoted fields (`"..."`) and escaped double quotes (`""`).
*/
function splitCsvLine(line, delimiter = ",") {
	const cells = [];
	let current = "";
	let inQuotes = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === "\"") {
			if (inQuotes && line[i + 1] === "\"") {
				current += "\"";
				i++;
			} else inQuotes = !inQuotes;
		} else if (ch === delimiter && !inQuotes) {
			cells.push(current);
			current = "";
		} else if (ch !== void 0) current += ch;
	}
	cells.push(current);
	return cells;
}
// src/core/timestamps.ts
/**
* Temporal engine: converts heterogeneous timestamps (epoch ms, epoch s, ISO-8601,
* relative seconds) to milliseconds, repairs them into one strictly increasing timeline,
* and computes `elapsedSec`, `dtSec`, and `isGap` (> 1.0 s).
*
* Tests:
*   npx vitest run test/timestamps.test.ts
*/
var DEFAULT_DT_SEC = .2;
/** Share of the stop that must be recorded, so that the time of its rows is known. */
var MIN_BRIDGED_STOP_SHARE = .8;
var EPOCH_MS_THRESHOLD = 0xe8d4a51000;
var ISO_8601_PATTERN = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;
/**
* Parses a raw timestamp into milliseconds, supporting:
* - (a) Unix epoch milliseconds (`>= 1e12`) or epoch seconds (`10` digits → `* 1000`)
* - (b) ISO-8601 strings (`YYYY-MM-DD HH:MM:SS.sss` or with `T`)
* - (c) Relative numeric seconds (`0.0`, `0.2`, `0.4` → `* 1000`)
*
* With `unit = 'ms'` numbers are always milliseconds, also when relative (`0`, `200`, `400`).
*
* Returns `NaN` for empty, nullish, invalid, or legacy non-ISO formats.
*/
function parseTimestampMs(ts, unit = "auto") {
	if (ts === null || ts === void 0) return NaN;
	if (typeof ts === "number") {
		if (!Number.isFinite(ts)) return NaN;
		return unit === "ms" || Math.abs(ts) >= EPOCH_MS_THRESHOLD ? ts : ts * 1e3;
	}
	const trimmed = ts.trim();
	if (trimmed === "") return NaN;
	const asNum = Number(trimmed);
	if (Number.isFinite(asNum)) return unit === "ms" || Math.abs(asNum) >= EPOCH_MS_THRESHOLD ? asNum : asNum * 1e3;
	if (ISO_8601_PATTERN.test(trimmed)) {
		const normalized = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T");
		const ms = Date.parse(normalized);
		return Number.isFinite(ms) ? ms : NaN;
	}
	return NaN;
}
/**
* Turns the recorded times into a strictly increasing timeline without dropping rows.
* The firmware reports every 200 ms but sends the time of the latest GPS fix, so a repeated
* time is a new sample: rows without a usable time are placed between their neighbours.
*/
function repairTimeline(rawMs, nominalMs = DEFAULT_DT_SEC * 1e3) {
	const n = rawMs.length;
	const raw = (i) => rawMs[i] ?? NaN;
	const unreadable = (i) => !Number.isFinite(raw(i));
	const mostReadable = rawMs.filter(Number.isFinite).length * 2 >= n;
	const frozen = new Array(n).fill(false);
	let hasUnbridgedStop = false;
	for (let start = 0, i = 1; i <= n; i++) {
		if (i < n && (raw(i) === raw(start) || unreadable(i) && unreadable(start))) continue;
		const coldStart = start === 0 && unreadable(start) && mostReadable;
		if (i - start > 25 && !coldStart) {
			frozen.fill(true, start, i);
			if (!isBridged(unreadable(start) ? start - 1 : start, i, raw, nominalMs)) hasUnbridgedStop = true;
		}
		start = i;
	}
	const anchors = longestIncreasingRun(rawMs);
	relaxCrowdedAnchors(anchors, raw, nominalMs);
	const timesMs = new Array(n);
	const first = anchors[0];
	if (first === void 0) for (let i = 0; i < n; i++) timesMs[i] = i * nominalMs;
	else {
		for (let i = 0; i < first; i++) timesMs[i] = raw(first) - nominalMs * (first - i);
		for (let k = 0; k < anchors.length; k++) {
			const a = anchors[k] ?? 0;
			const b = anchors[k + 1];
			const end = b ?? n;
			const gap = b !== void 0 && spansGap(a, b, raw, nominalMs);
			const step = b === void 0 || gap ? nominalMs : Math.min(nominalMs, (raw(b) - raw(a)) / (b - a));
			let afterGap = false;
			for (let i = a; i < end; i++) {
				if (gap && i > a && !afterGap) afterGap = raw(i) - raw(a) > raw(end) - raw(i) && raw(i) - raw(end) <= raw(end) - raw(a);
				timesMs[i] = afterGap ? raw(end) - step * (end - i) : raw(a) + step * (i - a);
			}
		}
	}
	let repairedCount = 0;
	for (let i = 0; i < n; i++) if (!(Math.abs((timesMs[i] ?? 0) - raw(i)) < .5)) repairedCount++;
	return {
		timesMs,
		repairedCount,
		frozen,
		hasUnbridgedStop
	};
}
/**
* Indexes of the longest strictly increasing subsequence of the finite times (the first row of
* a repeated time wins), so one wild value cannot displace the rest of the recording.
*/
function longestIncreasingRun(values) {
	const tails = [];
	const previous = new Array(values.length).fill(-1);
	for (let i = 0; i < values.length; i++) {
		const v = values[i];
		if (v === void 0 || !Number.isFinite(v)) continue;
		let lo = 0;
		let hi = tails.length;
		while (lo < hi) {
			const mid = lo + hi >>> 1;
			if ((values[tails[mid] ?? 0] ?? 0) < v) lo = mid + 1;
			else hi = mid;
		}
		if (lo < tails.length && values[tails[lo] ?? 0] === v) continue;
		previous[i] = lo > 0 ? tails[lo - 1] ?? -1 : -1;
		tails[lo] = i;
	}
	const result = [];
	for (let i = tails[tails.length - 1] ?? -1; i >= 0; i = previous[i] ?? -1) result.push(i);
	return result.reverse();
}
/** Whether rows `a` to `b` are too far apart to have been recorded without an interruption. */
function spansGap(a, b, raw, nominalMs) {
	return raw(b) - raw(a) - (b - a - 1) * nominalMs > 1e3;
}
/** Whether the rows from `a` to `b` account for the time between them, up to `MAX_BRIDGED_STOP_SEC`. */
function isBridged(a, b, raw, nominalMs) {
	const clockMs = raw(b) - raw(a);
	const recordedMs = (b - a) * nominalMs;
	return clockMs <= 6e4 && recordedMs >= clockMs * MIN_BRIDGED_STOP_SHARE && recordedMs <= clockMs + 1e3;
}
/**
* Where rows are squeezed closer than the nominal interval, releases the neighbouring anchor
* that has spare time around it (the 200, 400, 0, 200 ms pattern becomes four even steps).
* A recording gap is not spare time: an anchor next to one is never released.
*/
function relaxCrowdedAnchors(anchors, raw, nominalMs) {
	const toleranceMs = 1;
	const spareMs = (a, b) => a === void 0 || b === void 0 || spansGap(a, b, raw, nominalMs) ? 0 : (raw(b) - raw(a)) / (b - a) - nominalMs;
	for (let k = 0; k + 1 < anchors.length; k++) {
		const a = anchors[k] ?? 0;
		const b = anchors[k + 1] ?? 0;
		if (b - a < 2 || spareMs(a, b) >= -1) continue;
		const before = spareMs(anchors[k - 1], a);
		const after = spareMs(b, anchors[k + 2]);
		if (before <= toleranceMs && after <= toleranceMs) continue;
		anchors.splice(before > after ? k : k + 1, 1);
		k = Math.max(-1, k - 2);
	}
}
/**
* Computes `{ elapsedSec, dtSec, isGap }` for each sample in `timestampsMs`, after repairing
* the timeline. Each interval is measured from the previous repaired time. Gaps with
* `rawDt > 1.0 s` set `isGap = true` and fall back to `defaultDtSec` (`0.20 s`) for `dtSec`
* while preserving true `elapsedSec`.
*/
function computeSampleTiming(timestampsMs, defaultDtSec = DEFAULT_DT_SEC) {
	const { timesMs } = repairTimeline(timestampsMs, defaultDtSec * 1e3);
	const startMs = timesMs[0] ?? 0;
	return timesMs.map((ms, i) => {
		const elapsedSec = (ms - startMs) / 1e3;
		if (i === 0) return {
			elapsedSec,
			dtSec: defaultDtSec,
			isGap: false
		};
		const rawDt = (ms - (timesMs[i - 1] ?? ms)) / 1e3;
		const isGap = rawDt > 1;
		return {
			elapsedSec,
			dtSec: isGap ? defaultDtSec : rawDt,
			isGap
		};
	});
}
// src/core/parser.ts
/**
* Multi-format telemetry CSV parser (`labsis_v22_export` 33 columns and `generic_iso`).
* Preserves tunnel rows (empty or 0,0 `lat/lon` -> `gpsValid: false`), applies robust
* milli-G detection (median |accelZ| > 100 || p95 xy > 15), spike filtering, and `extraChannels` discovery.
*
* Tests:
*   npx vitest run test/parser.test.ts
*/
var MILLI_G_MEDIAN_ACCEL_Z_THRESHOLD = 100;
var MILLI_G_P95_XY_THRESHOLD = 15;
var SPIKE_ACCEL_LIMIT_G = 25;
var SPIKE_GYRO_LIMIT_DPS = 2e3;
/** A working accelerometer measures about 1 g. Readings far below that mean there is no sensor. */
var IMU_DEAD_ACCEL_G = .3;
/** Identical readings for this long (5 s at 5 Hz) mean a stuck bus: real values keep changing. */
var IMU_FROZEN_MIN_ROWS = 25;
/** An isolated bad reading repeats the last good one for this long (1 s), then reads as level. */
var IMU_HOLD_ROWS = 5;
var GENERIC_CORE_COLUMNS = /* @__PURE__ */ new Set([
	"timestamp",
	"lat",
	"lon",
	"speed",
	"accelX",
	"accelY",
	"accelZ",
	"gyroZ",
	"gyroX",
	"gyroY",
	"alt"
]);
var V22_KNOWN_COLUMNS = /* @__PURE__ */ new Set([
	"sample_index",
	"timestamp",
	"timestamp_ms",
	"elapsed_s",
	"dt_s",
	"lat",
	"lon",
	"speed_kmh",
	"speed_ms",
	"distance_cum_km",
	"heading_deg",
	"accel_x_raw_g",
	"accel_y_raw_g",
	"accel_z_raw_g",
	"accel_lat_comp_g",
	"accel_lon_comp_g",
	"gyro_x_dps",
	"gyro_y_dps",
	"gyro_z_dps",
	"road_grade_pct",
	"kamm_index",
	"session_id",
	"driver",
	"vehicle",
	"power_hp",
	"curb_weight_kg",
	"pilot_weight_kg",
	"passenger_weight_kg",
	"payload_kg",
	"gross_mass_kg",
	"limit_lat_g",
	"limit_accel_g",
	"limit_brake_g",
	"catalog_id"
]);
/**
* Multi-format telemetry CSV parser supporting:
* - `labsis_v22_export` (33-column session exports with compensated G, road grade, and vehicle metadata)
* - `generic_iso` (ISO 8855 / synthetic fixtures with `# key=value` headers and robust milli-G detection)
*/
function parseCsv(csvContent) {
	const metadata = {};
	const lines = csvContent.split(/\r?\n/);
	let headerLine = null;
	const dataLines = [];
	for (const rawLine of lines) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		if (trimmed.startsWith("#")) {
			const commentBody = trimmed.slice(1).trim();
			const eqIdx = commentBody.indexOf("=");
			if (eqIdx !== -1) {
				const key = commentBody.slice(0, eqIdx).trim();
				const value = commentBody.slice(eqIdx + 1).trim();
				if (key) metadata[key] = value;
			}
			continue;
		}
		if (headerLine === null) headerLine = trimmed;
		else dataLines.push(trimmed);
	}
	if (!headerLine) return {
		profile: "generic_iso",
		columns: [],
		delimiter: ",",
		rejectedRows: {
			incompleteRow: 0,
			invalidValue: 0,
			spike: 0
		},
		imuRows: {
			missing: 0,
			dead: 0,
			frozen: 0,
			invalid: 0
		},
		metadata,
		scalingFactor: 1,
		extraChannels: [],
		data: [],
		repairedTimestampCount: 0,
		imuFault: [],
		gpsTimeFrozen: [],
		hasUnbridgedStop: false,
		speedEstimated: [],
		speedOneSided: []
	};
	const delimiter = headerLine.includes(";") && !headerLine.includes(",") ? ";" : ",";
	const headers = splitCsvLine(headerLine, delimiter).map((h) => h.trim());
	const colIndex = /* @__PURE__ */ new Map();
	headers.forEach((header, idx) => {
		colIndex.set(header, idx);
	});
	const isV22 = metadata["frame"] !== "iso8855" && (colIndex.has("accel_x_raw_g") || colIndex.has("speed_kmh") || colIndex.has("accel_lat_comp_g") && colIndex.has("accel_lon_comp_g"));
	const profile = isV22 ? "labsis_v22_export" : "generic_iso";
	const knownCols = isV22 ? V22_KNOWN_COLUMNS : GENERIC_CORE_COLUMNS;
	const candidateExtraChannels = headers.filter((h) => h !== "" && !knownCols.has(h));
	const numericExtraSet = /* @__PURE__ */ new Set();
	const rawRows = [];
	const rejectedRows = {
		incompleteRow: 0,
		invalidValue: 0,
		spike: 0
	};
	const absAccelZValues = [];
	const maxAbsXyValues = [];
	let sessionVehicleMeta;
	/** Rows dropped because of what the IMU wrote; they count against the grade. */
	let rejectedImuRows = 0;
	for (const line of dataLines) {
		const cells = splitCsvLine(line, delimiter).map((c) => c.trim());
		if (cells.length < headers.length) {
			rejectedRows.incompleteRow++;
			continue;
		}
		const rawTimestamp = getCell(cells, colIndex, "timestamp");
		const numericTs = Number(rawTimestamp);
		const timestamp = rawTimestamp !== "" && Number.isFinite(numericTs) ? numericTs : rawTimestamp;
		const rawTsMs = isV22 ? getCell(cells, colIndex, "timestamp_ms") : "";
		const timestampMs = rawTsMs !== "" ? parseTimestampMs(rawTsMs, "ms") : parseTimestampMs(timestamp);
		const rawLat = parseOptionalNumber(cells, colIndex, "lat");
		const rawLon = parseOptionalNumber(cells, colIndex, "lon");
		const isTunnel = rawLat === void 0 || rawLon === void 0 || rawLat === 0 && rawLon === 0;
		const lat = isTunnel ? null : rawLat;
		const lon = isTunnel ? null : rawLon;
		const gpsValid = !isTunnel;
		const reading = parseReading(cells, colIndex, isV22 ? "speed_kmh" : "speed");
		const speed = reading === 0 && !gpsValid ? NaN : reading;
		const accelX = parseReading(cells, colIndex, isV22 ? "accel_x_raw_g" : "accelX");
		const accelY = parseReading(cells, colIndex, isV22 ? "accel_y_raw_g" : "accelY");
		const accelZ = parseReading(cells, colIndex, isV22 ? "accel_z_raw_g" : "accelZ");
		const gyroZ = parseReading(cells, colIndex, isV22 ? "gyro_z_dps" : "gyroZ");
		if (speed === null || accelX === null || accelY === null || accelZ === null || gyroZ === null) {
			rejectedRows.invalidValue++;
			if ([
				accelX,
				accelY,
				accelZ,
				gyroZ
			].includes(null)) rejectedImuRows++;
			continue;
		}
		if (Number.isFinite(accelZ)) absAccelZValues.push(Math.abs(accelZ));
		if (Number.isFinite(accelX) && Number.isFinite(accelY)) maxAbsXyValues.push(Math.max(Math.abs(accelX), Math.abs(accelY)));
		const row = {
			timestamp,
			timestampMs,
			lat,
			lon,
			gpsValid,
			speed,
			accelX,
			accelY,
			accelZ,
			gyroZ
		};
		const gyroX = parseOptionalNumber(cells, colIndex, isV22 ? "gyro_x_dps" : "gyroX");
		const gyroY = parseOptionalNumber(cells, colIndex, isV22 ? "gyro_y_dps" : "gyroY");
		const alt = parseOptionalNumber(cells, colIndex, "alt");
		if (gyroX !== void 0) row.gyroX = gyroX;
		if (gyroY !== void 0) row.gyroY = gyroY;
		if (alt !== void 0) row.alt = alt;
		if (isV22) {
			const accelLatCompG = parseOptionalNumber(cells, colIndex, "accel_lat_comp_g");
			const accelLonCompG = parseOptionalNumber(cells, colIndex, "accel_lon_comp_g");
			const roadGradePct = parseOptionalNumber(cells, colIndex, "road_grade_pct");
			const kammIndex = parseOptionalNumber(cells, colIndex, "kamm_index");
			if (accelLatCompG !== void 0) row.accelLatCompG = accelLatCompG;
			if (accelLonCompG !== void 0) row.accelLonCompG = accelLonCompG;
			if (roadGradePct !== void 0) row.roadGradePct = roadGradePct;
			if (kammIndex !== void 0) row.kammIndex = kammIndex;
			if (!sessionVehicleMeta) sessionVehicleMeta = extractV22SessionMeta(cells, colIndex);
		}
		if (candidateExtraChannels.length > 0) {
			const extras = {};
			for (const channel of candidateExtraChannels) {
				const val = parseOptionalNumber(cells, colIndex, channel);
				if (val !== void 0) {
					extras[channel] = val;
					numericExtraSet.add(channel);
				}
			}
			if (Object.keys(extras).length > 0) row.extras = extras;
		}
		rawRows.push(row);
	}
	const medianAbsAccelZ = computeMedian(absAccelZValues);
	const p95MaxAbsXy = computePercentile(maxAbsXyValues, .95);
	const scalingFactor = !isV22 && (medianAbsAccelZ > MILLI_G_MEDIAN_ACCEL_Z_THRESHOLD || p95MaxAbsXy > MILLI_G_P95_XY_THRESHOLD) ? 1e3 : 1;
	const filteredRows = [];
	for (const row of rawRows) {
		const accelX = row.accelX / scalingFactor;
		const accelY = row.accelY / scalingFactor;
		const accelZ = row.accelZ / scalingFactor;
		if (Math.abs(accelX) > SPIKE_ACCEL_LIMIT_G || Math.abs(accelY) > SPIKE_ACCEL_LIMIT_G || Math.abs(accelZ) > SPIKE_ACCEL_LIMIT_G || Math.abs(row.accelLatCompG ?? 0) > SPIKE_ACCEL_LIMIT_G || Math.abs(row.accelLonCompG ?? 0) > SPIKE_ACCEL_LIMIT_G || Math.abs(row.gyroZ) > SPIKE_GYRO_LIMIT_DPS) {
			rejectedRows.spike++;
			rejectedImuRows++;
			continue;
		}
		filteredRows.push({
			...row,
			accelX,
			accelY,
			accelZ
		});
	}
	const { counts, fault: imuFault } = checkImuReadings(filteredRows);
	const imuRows = {
		...counts,
		invalid: rejectedImuRows
	};
	const timeline = repairTimeline(filteredRows.map((r) => r.timestampMs));
	const timing = computeSampleTiming(timeline.timesMs);
	const isStale = filteredRows.map((row, i) => timeline.frozen[i] === true && row.timestampMs === filteredRows[i - 1]?.timestampMs);
	filteredRows.forEach((row, i) => {
		if (isStale[i]) row.speed = NaN;
	});
	const { estimated: speedEstimated, oneSided: speedOneSided } = estimateUnknownSpeeds(filteredRows, timing);
	const data = filteredRows.map((row, idx) => {
		const sampleTiming = timing[idx];
		return {
			...row,
			timestampMs: timeline.timesMs[idx] ?? row.timestampMs,
			elapsedSec: sampleTiming?.elapsedSec ?? 0,
			dtSec: sampleTiming?.dtSec ?? .2,
			isGap: sampleTiming?.isGap ?? false,
			...speedEstimated[idx] ? { speedEstimated: true } : {}
		};
	});
	const extraChannels = candidateExtraChannels.filter((ch) => numericExtraSet.has(ch));
	return {
		profile,
		columns: headers,
		delimiter,
		rejectedRows,
		imuRows,
		metadata,
		...sessionVehicleMeta ? { sessionVehicleMeta } : {},
		scalingFactor,
		extraChannels,
		data,
		repairedTimestampCount: timeline.repairedCount,
		imuFault,
		gpsTimeFrozen: timeline.frozen,
		hasUnbridgedStop: timeline.hasUnbridgedStop,
		speedEstimated,
		speedOneSided
	};
}
/**
* Finds rows with a missing, dead (0 g) or frozen IMU and, so that playback still works,
* replaces their unusable values with the last good ones or with a level, still car.
*/
function checkImuReadings(rows) {
	const counts = {
		missing: 0,
		dead: 0,
		frozen: 0
	};
	const fault = new Array(rows.length).fill(false);
	const hasCompensated = rows.some((r) => r.accelLatCompG !== void 0 && r.accelLonCompG !== void 0);
	const signatures = rows.map((r) => [
		r.accelX,
		r.accelY,
		r.accelZ,
		r.gyroX,
		r.gyroY,
		r.gyroZ
	].join());
	const frozen = new Array(rows.length).fill(false);
	for (let start = 0, i = 1; i <= rows.length; i++) {
		if (i < rows.length && signatures[i] === signatures[start]) continue;
		if (i - start >= IMU_FROZEN_MIN_ROWS) frozen.fill(true, start, i);
		start = i;
	}
	const level = {
		accelX: 0,
		accelY: 0,
		accelZ: 1,
		gyroZ: 0
	};
	const channels = [
		"accelX",
		"accelY",
		"accelZ",
		"gyroZ"
	];
	let lastGood = level;
	let badRows = 0;
	rows.forEach((row, i) => {
		const blank = channels.some((c) => Number.isNaN(row[c]));
		const incompletePair = hasCompensated && (row.accelLatCompG === void 0 || row.accelLonCompG === void 0);
		const dead = !blank && Math.hypot(row.accelX, row.accelY, row.accelZ) < IMU_DEAD_ACCEL_G;
		if (blank || incompletePair) counts.missing++;
		else if (dead) counts.dead++;
		else if (frozen[i]) counts.frozen++;
		fault[i] = blank || incompletePair || dead || frozen[i] === true;
		if (!blank && !dead) {
			lastGood = {
				accelX: row.accelX,
				accelY: row.accelY,
				accelZ: row.accelZ,
				gyroZ: row.gyroZ
			};
			badRows = 0;
			return;
		}
		const fallback = ++badRows > IMU_HOLD_ROWS ? level : lastGood;
		for (const c of channels) if (dead || Number.isNaN(row[c])) row[c] = fallback[c];
	});
	return {
		counts,
		fault
	};
}
/**
* Fills unknown speeds, interpolating over time between the last and the next known ones (so a
* parked car stays at 0). With one side only it holds that value and marks the row `oneSided`,
* as it does with no side at all. Recording gaps are not crossed, but a report pause of up to 2 s
* between two rows without a speed does not split their stretch.
*/
function estimateUnknownSpeeds(rows, timing) {
	const unknown = rows.map((r) => Number.isNaN(r.speed));
	const oneSided = new Array(rows.length).fill(false);
	const elapsed = (i) => timing[i]?.elapsedSec ?? 0;
	for (let start = 0; start < rows.length; start++) {
		if (!unknown[start]) continue;
		let end = start + 1;
		while (end < rows.length && unknown[end] && elapsed(end) - elapsed(end - 1) <= 2) end++;
		const before = start > 0 && !timing[start]?.isGap ? rows[start - 1] : void 0;
		const after = end < rows.length && !timing[end]?.isGap ? rows[end] : void 0;
		const from = before?.speed ?? after?.speed ?? 0;
		const to = after?.speed ?? from;
		const spanSec = before && after ? elapsed(end) - elapsed(start - 1) : 0;
		for (let i = start; i < end; i++) {
			const row = rows[i];
			if (!row) continue;
			const share = spanSec > 0 ? (elapsed(i) - elapsed(start - 1)) / spanSec : 0;
			row.speed = from + (to - from) * share;
			oneSided[i] = !(before && after);
		}
		start = end - 1;
	}
	return {
		estimated: unknown,
		oneSided
	};
}
function extractV22SessionMeta(cells, colIndex) {
	const sessionId = parseOptionalString(cells, colIndex, "session_id");
	const driver = parseOptionalString(cells, colIndex, "driver");
	const vehicle = parseOptionalString(cells, colIndex, "vehicle");
	const catalogId = parseOptionalNumber(cells, colIndex, "catalog_id");
	const powerHp = parseOptionalNumber(cells, colIndex, "power_hp");
	const curbWeightKg = parseOptionalNumber(cells, colIndex, "curb_weight_kg");
	const pilotWeightKg = parseOptionalNumber(cells, colIndex, "pilot_weight_kg");
	const passengerWeightKg = parseOptionalNumber(cells, colIndex, "passenger_weight_kg");
	const payloadKg = parseOptionalNumber(cells, colIndex, "payload_kg");
	const grossMassKg = parseOptionalNumber(cells, colIndex, "gross_mass_kg");
	const limitLatG = parseOptionalNumber(cells, colIndex, "limit_lat_g");
	const limitAccelG = parseOptionalNumber(cells, colIndex, "limit_accel_g");
	const limitBrakeG = parseOptionalNumber(cells, colIndex, "limit_brake_g");
	return {
		...sessionId !== void 0 ? { sessionId } : {},
		...driver !== void 0 ? { driver } : {},
		...vehicle !== void 0 ? { vehicle } : {},
		...catalogId !== void 0 ? { catalogId } : {},
		...powerHp !== void 0 ? { powerHp } : {},
		...curbWeightKg !== void 0 ? { curbWeightKg } : {},
		...pilotWeightKg !== void 0 ? { pilotWeightKg } : {},
		...passengerWeightKg !== void 0 ? { passengerWeightKg } : {},
		...payloadKg !== void 0 ? { payloadKg } : {},
		...grossMassKg !== void 0 ? { grossMassKg } : {},
		...limitLatG !== void 0 ? { limitLatG } : {},
		...limitAccelG !== void 0 ? { limitAccelG } : {},
		...limitBrakeG !== void 0 ? { limitBrakeG } : {}
	};
}
function computeMedian(values) {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
	return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}
function computePercentile(values, p) {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))))] ?? 0;
}
function getCell(cells, colIndex, name) {
	const idx = colIndex.get(name);
	return idx !== void 0 ? cells[idx] ?? "" : "";
}
/** NaN for a blank cell, null for a cell that is not a number. */
function parseReading(cells, colIndex, name) {
	const raw = getCell(cells, colIndex, name);
	if (raw === "") return NaN;
	const num = Number(raw);
	return Number.isFinite(num) ? num : null;
}
function parseOptionalString(cells, colIndex, name) {
	const raw = getCell(cells, colIndex, name);
	return raw !== "" ? raw : void 0;
}
function parseOptionalNumber(cells, colIndex, name) {
	const raw = getCell(cells, colIndex, name);
	if (raw === "") return void 0;
	const num = Number(raw);
	return Number.isFinite(num) ? num : void 0;
}
// src/core/kamm.ts
var GRAVITY_MS2$3 = 9.80665;
var MM_PER_INCH$1 = 25.4;
var DEFAULT_TIRE_RADIUS_M = .316;
var DEFAULT_TIRE_WIDTH_MM = 205;
var HP_TO_WATTS = 745.7;
var REF_SPEED_MS = 15;
/** Dry grip for which the road limits are defined. */
var REF_GRIP_G = .95;
/**
* Competition headroom over the car's own road limit (PROVISIONAL until validated with labelled
* drives, A-10). 1.25 is the expansion v2.2 already applied to acceleration. A single ratio keeps
* the order between cars on every axis, and on dry grip only the strongest road limits
* (above 0.76 g) reach the grip ceiling, where cars stop being told apart.
*/
var COMPETITION_LIMIT_FACTOR = 1.25;
var IMPLICIT_COMMERCIAL_ASPECT_RATIO = 80;
/**
* Extracts average tire width in mm from catalog tire strings, supporting
* staggered sizes (`245/40 ZR 18 // 325/30 ZR 18` -> `285 mm`), commercial
* (`185 R15 C`), and compact (`P24570 R17`) formats.
*/
function parseAverageTireWidthMm(tireSizeStr) {
	if (typeof tireSizeStr !== "string" || !tireSizeStr.trim()) return DEFAULT_TIRE_WIDTH_MM;
	const widths = [];
	for (const m of tireSizeStr.matchAll(/(\d{3})\s*\//g)) {
		const w = Number(m[1]);
		if (Number.isFinite(w) && w >= 125 && w <= 385) widths.push(w);
	}
	if (widths.length === 0) for (const m of tireSizeStr.matchAll(/(?:^|[\s/P-])(\d{3})(?:\d{2})?\s*[A-Za-z]*[Rr]\s*\d{2}/gi)) {
		const w = Number(m[1]);
		if (Number.isFinite(w) && w >= 125 && w <= 385) widths.push(w);
	}
	if (widths.length === 0) return DEFAULT_TIRE_WIDTH_MM;
	let sum = 0;
	for (const w of widths) sum += w;
	return sum / widths.length;
}
/**
* Parses a commercial tire size string into nominal average outer radius in meters.
* Supports standard (`195/55 R16`), staggered (`//`), `ZR`, no-`R` (`185/65 15`),
* triple-slash (`255/40/20`), hyphenated (`215/70 - R15`), compact (`P24570 R17`),
* and commercial implicit-80% (`185 R15 C`) formats.
*/
function calculateTireRadius(tireSizeStr) {
	if (typeof tireSizeStr !== "string" || !tireSizeStr.trim()) return DEFAULT_TIRE_RADIUS_M;
	const radii = [];
	for (const m of tireSizeStr.matchAll(/(\d{3})\s*\/\s*(\d{2})\s*(?:[-\s/]*[A-Za-z]*[Rr]\s*|[-\s/]+)(\d{2})\b/g)) pushValidRadius(radii, Number(m[1]), Number(m[2]), Number(m[3]));
	if (radii.length === 0) for (const m of tireSizeStr.matchAll(/(?:^|[\s/P-])(\d{3})(\d{2})\s*[A-Za-z]*[Rr]\s*(\d{2})\b/gi)) pushValidRadius(radii, Number(m[1]), Number(m[2]), Number(m[3]));
	if (radii.length === 0) for (const m of tireSizeStr.matchAll(/(?:^|[\s/P-])(\d{3})\s*[A-Za-z]*[Rr]\s*(\d{2})\b/gi)) pushValidRadius(radii, Number(m[1]), IMPLICIT_COMMERCIAL_ASPECT_RATIO, Number(m[2]));
	if (radii.length === 0) return DEFAULT_TIRE_RADIUS_M;
	let sum = 0;
	for (const r of radii) sum += r;
	return sum / radii.length;
}
/**
* Computes continuous 3-axis Kamm v2.2 friction ellipse bounds (`+accel`, `-brake`, `±lat`)
* with propulsion, tire footprint, chassis/body modifiers, payload sensitivity,
* competition expansion, and strict low-grip physical clamping (`<= gripLimitG`).
*/
function computeDynamicKammLimits(specs, mode) {
	const gripLimitG = specs.surfaceGrip > 0 ? specs.surfaceGrip : REF_GRIP_G;
	const curbMassKg = Math.max(1, specs.curbMassKg || specs.grossMassKg);
	const grossMassKg = Math.max(curbMassKg, specs.grossMassKg);
	const effectivePayloadKg = Math.max(0, specs.payloadKg ?? grossMassKg - curbMassKg);
	const massRatio = curbMassKg / grossMassKg;
	const powerHp = Math.max(1, specs.powerHp);
	const powerToWeight = powerHp / (grossMassKg / 1e3);
	const drivetrain = (specs.drivetrain ?? "FWD").trim().toUpperCase();
	const segment = (specs.segment ?? "").trim().toLowerCase();
	const bodyStyle = (specs.bodyStyle ?? "").trim().toLowerCase();
	const powerAccelG = powerHp * HP_TO_WATTS / (grossMassKg * REF_SPEED_MS * GRAVITY_MS2$3);
	const t0100 = specs.accel0100S;
	const a0100 = t0100 !== void 0 && Number.isFinite(t0100) && t0100 >= 1.8 && t0100 <= 25 ? 27.7778 / (t0100 * GRAVITY_MS2$3) * massRatio : powerAccelG * .85;
	const kDrive = drivetrain.includes("AWD") || drivetrain.includes("4WD") || drivetrain.includes("4X4") ? 1.08 : drivetrain.includes("RWD") ? 1.02 : .92;
	const torqueNm = specs.torqueNm ?? 0;
	const torqueBonus = torqueNm > 0 ? Math.min(.06, Math.max(0, (torqueNm / (grossMassKg / 1e3) - 120) / 2500)) : 0;
	const rawAccelG = (.18 + .34 * powerAccelG + .32 * a0100 + torqueBonus) * kDrive;
	const roadAccel = round2(Math.min(.85, Math.max(.3, rawAccelG)));
	const avgTireWidthMm = parseAverageTireWidthMm(specs.tireSize);
	const tireRadiusM = specs.tireSize && specs.tireSize.trim() !== "" ? calculateTireRadius(specs.tireSize) : specs.tireRadiusM > 0 ? specs.tireRadiusM : DEFAULT_TIRE_RADIUS_M;
	const kTire = Math.min(1.18, Math.max(.9, Math.pow(avgTireWidthMm / 205, .32) * Math.pow(tireRadiusM / .316, .15)));
	const carSegment = bodyStyle.includes("truck") || bodyStyle.includes("pickup") || segment.includes("pickup") ? "" : segment;
	let kChassis = 1;
	if (carSegment.includes("exotic") || carSegment.includes("supercar")) kChassis = 1.32;
	else if (carSegment.includes("sport") || carSegment.includes("coupe") || bodyStyle.includes("roadster") || bodyStyle.includes("spyder") || bodyStyle.includes("spider")) kChassis = 1.15;
	else if (carSegment.includes("executive") || carSegment.includes("premium") || carSegment.includes("luxury") || carSegment.includes("midsize") || carSegment.includes("large")) kChassis = 1.06;
	else if (carSegment.includes("compact")) kChassis = 1.02;
	else if (carSegment.includes("small") || carSegment.includes("mini") || carSegment.includes("city") || carSegment.includes("micro") || carSegment.includes("kei")) kChassis = .94;
	let kBody = 1;
	if (segment.includes("exotic") || segment.includes("supercar") || bodyStyle.includes("coup") || bodyStyle.includes("spyder") || bodyStyle.includes("spider") || bodyStyle.includes("roadster") || segment.includes("roadster")) kBody = 1.04;
	else if (bodyStyle.includes("suv") || bodyStyle.includes("crossover") || segment.includes("crossover") || segment.includes("suv") || segment.includes("pickup") || bodyStyle.includes("truck")) kBody = .91;
	else if (segment.includes("mpv") || bodyStyle.includes("van")) kBody = .93;
	else if (bodyStyle.includes("wagon") || bodyStyle.includes("estate") || bodyStyle.includes("sw")) kBody = .97;
	const deltaPayload = .12 * Math.min(.35, effectivePayloadKg / curbMassKg);
	const rawLatG = .47 * kTire * kChassis * kBody - deltaPayload;
	const roadLat = round2(Math.min(.82, Math.max(.38, rawLatG)));
	const rawBrakeG = .52 * kTire * kChassis - .5 * deltaPayload;
	const roadBrake = round2(Math.min(.85, Math.max(.42, roadAccel, roadLat, rawBrakeG)));
	let accelLimit = roadAccel;
	let latLimit = roadLat;
	let brakeLimit = roadBrake;
	if (mode === "competition") {
		const compScale = COMPETITION_LIMIT_FACTOR * (gripLimitG / REF_GRIP_G);
		accelLimit = round2(Math.min(gripLimitG, roadAccel * compScale));
		latLimit = round2(Math.min(gripLimitG, roadLat * compScale));
		brakeLimit = round2(Math.min(gripLimitG, roadBrake * compScale));
	} else if (gripLimitG < REF_GRIP_G) {
		const gripScale = gripLimitG / REF_GRIP_G;
		accelLimit = round2(Math.min(gripLimitG, roadAccel * gripScale));
		latLimit = round2(Math.min(gripLimitG, roadLat * gripScale));
		brakeLimit = round2(Math.min(gripLimitG, Math.max(roadBrake * gripScale, accelLimit, latLimit)));
	}
	accelLimit = Math.min(gripLimitG, accelLimit);
	latLimit = Math.min(gripLimitG, latLimit);
	brakeLimit = Math.min(gripLimitG, Math.max(brakeLimit, accelLimit));
	return {
		accelLimit,
		brakeLimit,
		latLimit,
		gripLimitG,
		diagnostics: {
			curbMassKg,
			grossMassKg,
			effectivePayloadKg,
			powerToWeight: Number(powerToWeight.toFixed(1)),
			avgTireWidthMm: Math.round(avgTireWidthMm),
			tireRadiusM: Number(tireRadiusM.toFixed(3)),
			kDrive,
			kTire: Number(kTire.toFixed(3)),
			kChassis: Number(kChassis.toFixed(3)),
			kBody,
			deltaPayload: Number(deltaPayload.toFixed(4))
		}
	};
}
/**
* Computes the dimensionless asymmetric Kamm friction circle utilization index.
* Uses `accelLimit` for `axG >= 0` and `brakeLimit` for `axG < 0`.
*/
function computeKammIndex(axG, ayG, limits) {
	const lonLimit = axG < 0 ? limits.brakeLimit : limits.accelLimit;
	const safeLon = lonLimit > 0 ? lonLimit : 1;
	const safeLat = limits.latLimit > 0 ? limits.latLimit : 1;
	return Math.hypot(axG / safeLon, ayG / safeLat);
}
function pushValidRadius(radii, widthMm, aspectRatio, rimDiameterIn) {
	if (Number.isFinite(widthMm) && Number.isFinite(aspectRatio) && Number.isFinite(rimDiameterIn) && widthMm >= 125 && widthMm <= 385 && aspectRatio >= 20 && aspectRatio <= 95 && rimDiameterIn >= 10 && rimDiameterIn <= 26) {
		const sidewallMm = widthMm * (aspectRatio / 100);
		const rimRadiusMm = rimDiameterIn * MM_PER_INCH$1 / 2;
		radii.push((rimRadiusMm + sidewallMm) / 1e3);
	}
}
function round2(value) {
	return Number(value.toFixed(2));
}
// src/core/scoring.ts
/**
* Incident engine (7 categories), ISO 8855 yaw slip detection (`evaluateIncidentSlip`),
* gap-safe temporal debouncing (1.0 s), 5 Driving Skill Pillars (zero double-counting),
* scoring version (`SCORING_VERSION`),
* overall score (A+..D), and data sufficiency rule (`>= 1500` samples AND `>= 120 s` moving).
*
* Tests:
*   npx vitest run test/scoring.test.ts
*/
var GRAVITY_MS2$2 = 9.80665;
var RAD_TO_DEG$1 = 180 / Math.PI;
/** Stamped on every grade. Grades of different versions are never compared. */
var SCORING_VERSION = "v2.3";
/** Two events exactly one window apart can differ by a floating-point error more than that. */
var TIME_EPSILON_S = 1e-6;
var MIN_SUFFICIENT_SAMPLES = 1500;
var MIN_SLIP_SPEED_MS = 25 / 3.6;
var SLIP_RESIDUAL_THRESHOLD_G = .35;
var PILLAR_CATEGORY_MAP = {
	cornering: ["lateral"],
	braking: ["braking"],
	traction: [
		"slip",
		"combined_brake",
		"combined_traction"
	],
	chassis: ["bump"],
	powertrain: ["acceleration"]
};
/**
* Evaluates kinematic yaw slip while preserving ISO 8855 sign conventions:
* `slipResidualG = |ay_ISO / g - (u * omegaZ_ISO) / g| > 0.35 G`,
* gated to `u > 25 / 3.6 m/s` (~6.944 m/s) to suppress low-speed noise.
*/
function evaluateIncidentSlip(ayIsoMs2, speedMs, omegaZRadS) {
	if (speedMs <= MIN_SLIP_SPEED_MS) return {
		isSlip: false,
		slipResidualG: 0
	};
	const ayG = ayIsoMs2 / GRAVITY_MS2$2;
	const expectedLatG = speedMs * omegaZRadS / GRAVITY_MS2$2;
	const slipResidualG = Math.abs(ayG - expectedLatG);
	return {
		isSlip: slipResidualG > SLIP_RESIDUAL_THRESHOLD_G,
		slipResidualG
	};
}
/**
* Detects and classifies all 7 incident categories (`braking`, `acceleration`,
* `lateral`, `combined_brake`, `combined_traction`, `bump`, `slip`) with
* gap-safe 1.0 s debouncing (measured from the last event of the cluster) and
* descending severity sort.
*/
function detectIncidents(samples, limits) {
	const allIncidents = [];
	let activeCluster = null;
	let lastEventSec = 0;
	const firstMs = samples[0]?.timestampMs ?? NaN;
	for (let i = 0; i < samples.length; i++) {
		const p = samples[i];
		if (!p) continue;
		if (p.isGap && activeCluster) {
			allIncidents.push(activeCluster);
			activeCluster = null;
		}
		const speedKmh = p.speedMs * 3.6;
		const axG = p.ax / GRAVITY_MS2$2;
		const ayG = p.ay / GRAVITY_MS2$2;
		const azG = p.az / GRAVITY_MS2$2;
		const pitchRateDps = (p.omegaY ?? 0) * RAD_TO_DEG$1;
		const yawRateDps = Math.abs(p.omegaZ * RAD_TO_DEG$1);
		const currentLonLimit = axG < 0 ? limits.brakeLimit : limits.accelLimit;
		const normLon = Math.abs(axG) / (currentLonLimit > 0 ? currentLonLimit : 1);
		const normLat = Math.abs(ayG) / (limits.latLimit > 0 ? limits.latLimit : 1);
		const kammIndex = computeKammIndex(axG, ayG, limits);
		const verticalDeltaG = Math.abs(azG - 1);
		const isHarshBump = verticalDeltaG > .8 && Math.abs(pitchRateDps) > 18 && speedKmh > 35;
		const slipEval = evaluateIncidentSlip(p.ay, p.speedEstimated ? 0 : p.speedMs, p.omegaZ);
		if (speedKmh > 5 && (kammIndex > 1 || isHarshBump || slipEval.isSlip)) {
			let elapsedSec = 0;
			if (Number.isFinite(firstMs) && p.timestampMs !== void 0 && Number.isFinite(p.timestampMs) && p.timestampMs >= firstMs) elapsedSec = (p.timestampMs - firstMs) / 1e3;
			else if (Number.isFinite(p.elapsedSec)) elapsedSec = p.elapsedSec;
			if (activeCluster && startsNewCluster(lastEventSec, elapsedSec, 1)) {
				allIncidents.push(activeCluster);
				activeCluster = null;
			}
			lastEventSec = elapsedSec;
			const labelSec = Math.round(elapsedSec);
			const timeStr = `+${String(Math.floor(labelSec / 60)).padStart(2, "0")}:${String(labelSec % 60).padStart(2, "0")}`;
			const timestamp = p.timestamp ?? p.elapsedSec;
			let candidate = null;
			if (kammIndex > 1) {
				if (normLon < 1 && normLat < 1 || normLon > .65 && normLat > .65) {
					const excess = kammIndex - 1;
					const isBrakeCombo = axG < 0;
					candidate = {
						timeStr,
						elapsedSec,
						timestamp,
						lat: p.lat,
						lon: p.lon,
						category: isBrakeCombo ? "combined_brake" : "combined_traction",
						reason: `Combined Cornering & Longitudinal Load (${isBrakeCombo ? "Trail-Braking" : "Traction-Cornering"})`,
						intensity: `${Math.abs(ayG).toFixed(2)} G Lat + ${axG >= 0 ? "+" : "-"}${Math.abs(axG).toFixed(2)} G Lon`,
						excessRatio: excess,
						points: kammPoints(excess)
					};
				} else if (normLon >= normLat) {
					if (axG < 0) {
						const excess = (Math.abs(axG) - limits.brakeLimit) / limits.brakeLimit;
						candidate = {
							timeStr,
							elapsedSec,
							timestamp,
							lat: p.lat,
							lon: p.lon,
							category: "braking",
							reason: "Harsh Braking Shock",
							intensity: `${Math.abs(axG).toFixed(2)} G (Decel)`,
							excessRatio: excess,
							points: kammPoints(excess)
						};
					} else {
						const excess = (axG - limits.accelLimit) / limits.accelLimit;
						candidate = {
							timeStr,
							elapsedSec,
							timestamp,
							lat: p.lat,
							lon: p.lon,
							category: "acceleration",
							reason: "Excessive Traction Acceleration",
							intensity: `+${axG.toFixed(2)} G (Traction)`,
							excessRatio: excess,
							points: kammPoints(excess)
						};
					}
				} else {
					const excess = (Math.abs(ayG) - limits.latLimit) / limits.latLimit;
					candidate = {
						timeStr,
						elapsedSec,
						timestamp,
						lat: p.lat,
						lon: p.lon,
						category: "lateral",
						reason: "High Lateral Cornering G",
						intensity: `${Math.abs(ayG).toFixed(2)} G (Lateral)`,
						excessRatio: excess,
						points: kammPoints(excess)
					};
				}
			} else if (isHarshBump) {
				const excess = (verticalDeltaG - .8) / .8;
				candidate = {
					timeStr,
					elapsedSec,
					timestamp,
					lat: p.lat,
					lon: p.lon,
					category: "bump",
					reason: "Harsh Speed Bump / Curb Impact",
					intensity: `${verticalDeltaG.toFixed(2)} G (Vertical Shock)`,
					excessRatio: excess,
					points: verticalDeltaG > 1.2 ? 3 : 2
				};
			} else if (slipEval.isSlip) {
				const excess = (slipEval.slipResidualG - SLIP_RESIDUAL_THRESHOLD_G) / SLIP_RESIDUAL_THRESHOLD_G;
				candidate = {
					timeStr,
					elapsedSec,
					timestamp,
					lat: p.lat,
					lon: p.lon,
					category: "slip",
					reason: "Kinematic Slip (Oversteer / Understeer)",
					intensity: `${yawRateDps.toFixed(1)} °/s (Yaw Rate)`,
					excessRatio: excess,
					points: slipEval.slipResidualG > .5 ? 5 : 3
				};
			}
			if (candidate && isMoreSevere(candidate, activeCluster)) activeCluster = candidate;
		}
	}
	if (activeCluster) allIncidents.push(activeCluster);
	allIncidents.sort((a, b) => {
		if (b.points !== a.points) return b.points - a.points;
		return b.excessRatio - a.excessRatio;
	});
	return allIncidents;
}
/**
* Computes hybrid distance-duration normalization used for pillar scoring:
* `effectiveDistanceKm = max(2.0, 0.70 * totalDistanceKm + 0.30 * (movingMin / 2.5))`
*/
function computeEffectiveDistanceKm(totalDistanceKm, movingDurationSec) {
	const equivalentUrbanKm = Math.max(0, movingDurationSec) / 60 / 2.5;
	return Math.max(2, .7 * Math.max(0, totalDistanceKm) + .3 * equivalentUrbanKm);
}
/**
* Computes the 5 Driving Skill Pillars with strict 1:1 category mapping
* (zero multi-pillar double counting) and gap-safe longitudinal jerk tracking.
* `floored: false` leaves out the lowest score of each pillar. Only the margin of error uses it, to
* see how far errors move a pillar that is already at its lowest. No grade does.
*/
function computeDrivingSkillPillars(samples, incidents, effectiveDistanceKm = 10, floored = true) {
	const distFactor = Math.min(1.35, Math.max(.08, Math.pow(10 / Math.max(3, effectiveDistanceKm || 10), .42)));
	const sumByCategories = (cats, weight) => {
		let total = 0;
		for (const inc of incidents) if (cats.includes(inc.category)) total += inc.points * weight * distFactor;
		return total;
	};
	const corneringScore = clampInt(Math.round(100 - sumByCategories(PILLAR_CATEGORY_MAP.cornering, 2.5)), floored ? 20 : -Infinity, 100);
	const brakingScore = clampInt(Math.round(100 - sumByCategories(PILLAR_CATEGORY_MAP.braking, 2.5)), floored ? 20 : -Infinity, 100);
	const tractionScore = clampInt(Math.round(100 - sumByCategories(PILLAR_CATEGORY_MAP.traction, 2.2)), floored ? 20 : -Infinity, 100);
	const chassisScore = clampInt(Math.round(100 - sumByCategories(PILLAR_CATEGORY_MAP.chassis, 3.5)), floored ? 20 : -Infinity, 100);
	let harshShifts = 0;
	for (let i = 1; i < samples.length; i++) {
		const pCur = samples[i];
		const pPrev = samples[i - 1];
		if (!pCur || !pPrev || pCur.isGap) continue;
		const dt = pCur.dtSec > 0 ? pCur.dtSec : .2;
		const curLonG = pCur.ax / GRAVITY_MS2$2;
		const prevLonG = pPrev.ax / GRAVITY_MS2$2;
		if (pCur.speedMs * 3.6 > 12 && (curLonG > -.1 || prevLonG > -.1)) {
			if (Math.abs(curLonG - prevLonG) / dt > 1.75) harshShifts++;
		}
	}
	const powertrainLoss = sumByCategories(PILLAR_CATEGORY_MAP.powertrain, 2.5) + Math.min(15, harshShifts * 1.5 * distFactor);
	const powertrainScore = clampInt(Math.round(100 - powertrainLoss), floored ? 25 : -Infinity, 100);
	return [
		{
			name: "CORNERING STABILITY",
			desc: "Apex load & lateral G envelope",
			score: corneringScore,
			...getPillarGradeInfo(corneringScore)
		},
		{
			name: "BRAKING DISCIPLINE",
			desc: "Deceleration linearity & lockup avoidance",
			score: brakingScore,
			...getPillarGradeInfo(brakingScore)
		},
		{
			name: "TRACTION CONTROL",
			desc: "Yaw alignment & combined grip saturation",
			score: tractionScore,
			...getPillarGradeInfo(tractionScore)
		},
		{
			name: "CHASSIS CARE",
			desc: "Vertical shock & curb dampening",
			score: chassisScore,
			...getPillarGradeInfo(chassisScore)
		},
		{
			name: "POWERTRAIN SYMPATHY",
			desc: "Drivetrain smoothness & progressive torque",
			score: powertrainScore,
			...getPillarGradeInfo(powertrainScore)
		}
	];
}
/**
* Computes overall driver score (mean of the 5 pillars) and grade tier
* (`A+ >= 93`, `A >= 84`, `B >= 70`, `C >= 50`, `D < 50`).
*/
function computeOverallScore(pillars) {
	if (pillars.length === 0) return {
		score: 0,
		grade: "D",
		tierLabel: "AGGRESSIVE / HIGH RISK",
		tierColor: "#ef4444"
	};
	let sum = 0;
	for (const p of pillars) sum += p.score;
	const score = clampInt(Math.round(sum / pillars.length), 0, 100);
	if (score >= 93) return {
		score,
		grade: "A+",
		tierLabel: "EXCELLENT / PRO",
		tierColor: "#10b981"
	};
	if (score >= 84) return {
		score,
		grade: "A",
		tierLabel: "VERY GOOD / ADVANCED",
		tierColor: "#38bdf8"
	};
	if (score >= 70) return {
		score,
		grade: "B",
		tierLabel: "GOOD / SAFE",
		tierColor: "#fbbf24"
	};
	if (score >= 50) return {
		score,
		grade: "C",
		tierLabel: "AVERAGE / CAUTION",
		tierColor: "#f97316"
	};
	return {
		score,
		grade: "D",
		tierLabel: "AGGRESSIVE / HIGH RISK",
		tierColor: "#ef4444"
	};
}
/**
* Approved telemetry sufficiency rule (aligned with `generate_trip_debrief.js` v2.2):
* requires `>= 1500` samples (5 min at 5 Hz) AND `>= 120 s` moving duration.
*/
function hasSufficientTelemetry(sampleCount, movingDurationSec) {
	return sampleCount >= 1500 && movingDurationSec >= 120;
}
/** An event joins a cluster when it starts at most `windowS` after the cluster's last event. */
function startsNewCluster(lastEventSec, eventSec, windowS) {
	return eventSec - lastEventSec > windowS + TIME_EPSILON_S;
}
function kammPoints(excess) {
	if (excess < .15) return 2;
	if (excess <= .35) return 4;
	if (excess > .5) return 7;
	return 6;
}
function isMoreSevere(cand, cur) {
	if (!cur) return true;
	if (cand.points !== cur.points) return cand.points > cur.points;
	return cand.excessRatio > cur.excessRatio;
}
function getPillarGradeInfo(score) {
	if (score >= 90) return {
		grade: "GRADE A",
		color: "#10b981"
	};
	if (score >= 80) return {
		grade: "GRADE B",
		color: "#38bdf8"
	};
	if (score >= 70) return {
		grade: "GRADE C",
		color: "#fbbf24"
	};
	if (score >= 50) return {
		grade: "GRADE D",
		color: "#f97316"
	};
	return {
		grade: "GRADE F",
		color: "#f43f5e"
	};
}
function clampInt(value, min, max) {
	return Math.max(min, Math.min(max, value));
}
// src/core/soa.ts
/**
* Structure-of-Arrays (SoA) packing into contiguous TypedArrays (`TelemetryTrackSoA`)
* for zero-copy transfer between Web Worker and main thread via `postMessage(msg, transferables)`.
*
* Tests:
*   npx vitest run test/soa.test.ts
*/
var TRACK_FLAG = {
	GPS_VALID: 1,
	IS_GAP: 2,
	IS_TUNNEL_DR: 4,
	IS_SLIP: 8,
	SPEED_ESTIMATED: 16
};
/**
* Packs an array of processed telemetry frames into contiguous TypedArrays
* (`Float64Array` for time/coordinates, `Float32Array` for dynamics, `Uint8Array` for bitmask flags).
*/
function packToSoA(frames) {
	const n = frames.length;
	const t = new Float64Array(n);
	const lat = new Float64Array(n);
	const lon = new Float64Array(n);
	const x = new Float64Array(n);
	const y = new Float64Array(n);
	const speedMs = new Float32Array(n);
	const ax = new Float32Array(n);
	const ay = new Float32Array(n);
	const az = new Float32Array(n);
	const omegaZ = new Float32Array(n);
	const yaw = new Float32Array(n);
	const steerRad = new Float32Array(n);
	const rollRad = new Float32Array(n);
	const pitchRad = new Float32Array(n);
	const fzFL = new Float32Array(n);
	const fzFR = new Float32Array(n);
	const fzRL = new Float32Array(n);
	const fzRR = new Float32Array(n);
	const kammIndex = new Float32Array(n);
	const roadGradePct = new Float32Array(n);
	const distM = new Float32Array(n);
	const flags = new Uint8Array(n);
	for (let i = 0; i < n; i++) {
		const f = frames[i];
		if (!f) continue;
		t[i] = f.t;
		lat[i] = f.lat;
		lon[i] = f.lon;
		x[i] = f.x;
		y[i] = f.y;
		speedMs[i] = f.speedMs;
		ax[i] = f.ax;
		ay[i] = f.ay;
		az[i] = f.az;
		omegaZ[i] = f.omegaZ;
		yaw[i] = f.yaw;
		steerRad[i] = f.steerRad;
		rollRad[i] = f.rollRad;
		pitchRad[i] = f.pitchRad;
		fzFL[i] = f.fzFL;
		fzFR[i] = f.fzFR;
		fzRL[i] = f.fzRL;
		fzRR[i] = f.fzRR;
		kammIndex[i] = f.kammIndex;
		roadGradePct[i] = f.roadGradePct;
		distM[i] = f.distM;
		let mask = 0;
		if (f.gpsValid) mask |= TRACK_FLAG.GPS_VALID;
		if (f.isGap) mask |= TRACK_FLAG.IS_GAP;
		if (f.isTunnelDr) mask |= TRACK_FLAG.IS_TUNNEL_DR;
		if (f.isSlip) mask |= TRACK_FLAG.IS_SLIP;
		if (f.isSpeedEstimated) mask |= TRACK_FLAG.SPEED_ESTIMATED;
		flags[i] = mask;
	}
	return {
		length: n,
		t,
		lat,
		lon,
		x,
		y,
		speedMs,
		ax,
		ay,
		az,
		omegaZ,
		yaw,
		steerRad,
		rollRad,
		pitchRad,
		fzFL,
		fzFR,
		fzRL,
		fzRR,
		kammIndex,
		roadGradePct,
		distM,
		flags
	};
}
// src/core/dataQuality.ts
/** Share of the trip that may be estimated, repaired or missing before the conclusion drops. */
var MAX_DOUBTFUL_SHARE = .05;
/** Every condition that keeps this trip from having a grade. Empty when there is one. */
function findGradeBlockers(summary) {
	if (summary.isSufficientData) return [];
	const blockers = [...summary.dataQuality.gradeWithheldReasons];
	if (summary.sampleCount < 1500) blockers.push("few_samples");
	if (summary.measuredMovingSec < 120) blockers.push("little_movement");
	return blockers;
}
function stretchSec({ startSec, endSec }) {
	return endSec - startSec;
}
function longestStretch(stretches) {
	let longest = null;
	for (const stretch of stretches) if (!longest || stretchSec(stretch) > stretchSec(longest)) longest = stretch;
	return longest;
}
function total(stretches) {
	return {
		count: stretches.length,
		totalSec: stretches.reduce((sum, stretch) => sum + stretchSec(stretch), 0),
		longest: longestStretch(stretches)
	};
}
function assessDataQuality(trip, track) {
	const { summary, calibrationStats, vehicleSpecs, rowFaults } = trip;
	const { rejectedRows, imuRows, repairedTimestampCount, csvFixRows } = summary.dataQuality;
	const used = track.length;
	const timeAt = (row) => track.t[row] ?? 0;
	const hasFlag = (row, flag) => ((track.flags[row] ?? 0) & flag) !== 0;
	const isGap = (row) => hasFlag(row, TRACK_FLAG.IS_GAP);
	const hasPosition = (row) => hasFlag(row, TRACK_FLAG.GPS_VALID);
	const isBlind = (row) => !hasPosition(row) || rowFaults.gpsTimeFrozen[row] === true;
	const isSpeedEstimated = (row) => hasFlag(row, TRACK_FLAG.SPEED_ESTIMATED);
	const isImuFault = (row) => rowFaults.imu[row] === true;
	/**
	* A gap row is the first one after a recording gap, so the gap lies before it. Such a gap belongs
	* to a stretch of gaps (`withGaps`). Otherwise it splits the stretch, unless it is a report pause.
	*/
	function findStretches(matches, withGaps = false) {
		const stretches = [];
		let current = null;
		for (let row = 0; row < used; row++) {
			if (!matches(row)) {
				current = null;
				continue;
			}
			const sec = timeAt(row);
			const beforeSec = row > 0 ? timeAt(row - 1) : sec;
			const splits = !withGaps && isGap(row) && sec - beforeSec > 2;
			if (!current || splits) {
				const startSec = splits ? sec - DEFAULT_DT_SEC : beforeSec;
				current = {
					startRow: row,
					endRow: row,
					startSec,
					endSec: sec
				};
				stretches.push(current);
			}
			current.endRow = row;
			current.endSec = sec;
		}
		return stretches;
	}
	let measuredRows = 0;
	let positionRows = 0;
	let firstFixSec = null;
	for (let row = 0; row < used; row++) {
		if (hasPosition(row)) positionRows++;
		if (isBlind(row)) continue;
		measuredRows++;
		firstFixSec ??= timeAt(row);
	}
	const gaps = [];
	for (let row = 1; row < used; row++) {
		if (!isGap(row)) continue;
		gaps.push({
			startRow: row,
			endRow: row,
			startSec: timeAt(row - 1),
			endSec: timeAt(row)
		});
	}
	const rejectedTotal = rejectedRows.incompleteRow + rejectedRows.invalidValue + rejectedRows.spike;
	const { sources } = vehicleSpecs;
	const defaults = [
		"curbMass",
		"power",
		"payload",
		"tireSize"
	].filter((value) => sources?.[value] === "default");
	const facts = {
		rows: {
			read: used + rejectedTotal,
			used,
			rejected: rejectedRows,
			rejectedTotal,
			repairedTimes: repairedTimestampCount
		},
		gps: {
			coverage: used > 0 ? measuredRows / used : 0,
			droppedRows: csvFixRows - positionRows,
			outages: total(findStretches(isBlind)),
			firstFixSec
		},
		speed: {
			estimatedRows: summary.dataQuality.estimatedSpeedRows,
			estimated: total(findStretches(isSpeedEstimated))
		},
		gaps: total(gaps),
		unmeasured: total(findStretches((row) => isGap(row) || isBlind(row), true)),
		imu: {
			rows: imuRows,
			faults: total(findStretches(isImuFault))
		},
		needs: {
			samples: summary.sampleCount,
			minSamples: MIN_SUFFICIENT_SAMPLES,
			measuredMovingSec: summary.measuredMovingSec,
			movingSec: summary.movingDurationSec,
			minMovingSec: 120
		},
		calibration: {
			method: calibrationStats.method,
			warning: calibrationStats.warning ?? null
		},
		slope: null,
		vehicle: {
			sources: sources ?? null,
			defaults
		},
		stretches: findStretches((row) => isGap(row) || isBlind(row) || isSpeedEstimated(row) || isImuFault(row), true)
	};
	const blockers = findGradeBlockers(summary);
	const reservations = findReservations(facts, summary.totalElapsedSec, blockers);
	return {
		level: !summary.isSufficientData ? "insufficient" : reservations.length > 0 ? "reservations" : "good",
		reasons: [...blockers, ...reservations],
		...facts
	};
}
/** First what changes the grade itself, then what is missing from the trip. */
function findReservations({ rows, gps, speed, gaps, unmeasured, imu, calibration, vehicle }, tripSec, blockers) {
	const reasons = [];
	const { missing, dead, frozen, invalid } = imu.rows;
	const isLong = ({ longest }) => longest !== null && stretchSec(longest) > 30;
	if (gps.firstFixSec === null) reasons.push("no_gps");
	if (!blockers.some((blocker) => blocker.startsWith("imu_")) && missing + dead + frozen + invalid >= 25) reasons.push("some_imu_faults");
	if (calibration.warning !== null) reasons.push("calibration_warning");
	if (vehicle.defaults.length > 0) reasons.push("default_vehicle_values");
	const lowCoverage = 1 - gps.coverage > MAX_DOUBTFUL_SHARE;
	if (gps.firstFixSec !== null) {
		if (lowCoverage) reasons.push("low_gps_coverage");
		if (isLong(gps.outages) || isLong(unmeasured) && !isLong(gaps)) reasons.push("long_gps_outage");
	}
	if (gaps.totalSec > tripSec * .05 || isLong(gaps)) reasons.push("recording_gaps");
	if (!lowCoverage && speed.estimatedRows > rows.used * .05) reasons.push("estimated_speed");
	if (rows.rejectedTotal > rows.read * .01) reasons.push("rejected_rows");
	if (rows.repairedTimes > rows.used * .05) reasons.push("repaired_times");
	return reasons;
}
// src/core/kinematics.ts
var WGS84_A = 6378137;
var WGS84_E2 = .00669437999;
var DEG_TO_RAD$2 = Math.PI / 180;
var RAD_TO_DEG = 180 / Math.PI;
var ALPHA_GPS = .15;
var MIN_GPS_YAW_SPEED_MS = 2;
var MIN_GPS_YAW_DISP_M = .2;
/** A fix that could only be reached faster than this is an impossible jump. */
var MAX_PLAUSIBLE_GPS_MS = 260 / 3.6;
/** After this long without a fix, the next one starts a new stretch. */
var MAX_FIX_PAUSE_SEC = 1;
/** A contradicted stretch with up to this many fixes on the move (30 s at 5 Hz) is dropped whole. */
var MAX_DISPLACED_FIXES = 150;
/** Below this speed, position changes are GPS jitter and add no distance. */
var MIN_DISTANCE_SPEED_KMH = 2;
function wgs84CurvatureRadii(originLatDeg) {
	const phi0 = originLatDeg * DEG_TO_RAD$2;
	const sinPhi = Math.sin(phi0);
	const cosPhi = Math.cos(phi0);
	const denom = 1 - WGS84_E2 * sinPhi * sinPhi;
	const rn = WGS84_A / Math.sqrt(denom);
	return {
		rm: WGS84_A * .99330562001 / Math.pow(denom, 1.5),
		rn,
		cosPhi
	};
}
/**
* Projects WGS84 `(lat, lon)` degrees into local tangent ENU meters
* (`+x = East`, `+y = North`) around `origin` using WGS84 radii `R_M` and `R_N`.
*/
function wgs84ToEnu(lat, lon, origin) {
	const { rm, rn, cosPhi } = wgs84CurvatureRadii(origin.lat);
	const dLatRad = (lat - origin.lat) * DEG_TO_RAD$2;
	return {
		x: (lon - origin.lon) * DEG_TO_RAD$2 * rn * cosPhi,
		y: dLatRad * rm
	};
}
/**
* Inverse projection from local tangent ENU meters (`+x = East`, `+y = North`)
* back to WGS84 `(lat, lon)` degrees around `origin`.
*/
function enuToWgs84(x, y, origin) {
	const { rm, rn, cosPhi } = wgs84CurvatureRadii(origin.lat);
	const dLatRad = y / rm;
	const dLonRad = Math.abs(cosPhi) > 1e-12 ? x / (rn * cosPhi) : 0;
	return {
		lat: origin.lat + dLatRad * RAD_TO_DEG,
		lon: origin.lon + dLonRad * RAD_TO_DEG
	};
}
function normalizeAngle(rad) {
	return Math.atan2(Math.sin(rad), Math.cos(rad));
}
function shortestAngleDelta(fromRad, toRad) {
	return Math.atan2(Math.sin(toRad - fromRad), Math.cos(toRad - fromRad));
}
function isReachable(from, to) {
	if (!from || !to) return true;
	const dt = to.elapsedSec - from.sinceSec;
	if (dt <= 0) return true;
	const step = wgs84ToEnu(to.lat, to.lon, from);
	return Math.hypot(step.x, step.y) <= MAX_PLAUSIBLE_GPS_MS * dt;
}
/**
* Takes the position away from fixes that are impossible jumps (over 260 km/h).
*
* The fixes are split into stretches at impossible steps and at pauses without a fix. Long stretches
* are trusted first, those with the most driving ahead, then the short ones, longest first. So
* neither a wrong first fix nor a wrong position held while parked condemns the rest of the trip.
* A fix is kept if it can be reached from the trusted fix before it and can reach the one after it.
* A stretch with little driving in it and any fix that fails this is displaced, and dropped whole.
*/
function dropImpossibleFixes(samples) {
	const fixes = [];
	const stretches = [];
	samples.forEach((s, index) => {
		if (!s.gpsValid || s.lat === null || s.lon === null) return;
		const last = fixes[fixes.length - 1];
		const moving = s.speedMs * 3.6 >= MIN_DISTANCE_SPEED_KMH;
		const sinceSec = moving && last?.lat === s.lat && last.lon === s.lon && s.elapsedSec - last.sinceSec <= MAX_FIX_PAUSE_SEC ? last.sinceSec : s.elapsedSec;
		const fix = {
			index,
			lat: s.lat,
			lon: s.lon,
			elapsedSec: s.elapsedSec,
			sinceSec
		};
		let stretch = stretches[stretches.length - 1];
		const resumed = !last || fix.elapsedSec - last.elapsedSec > MAX_FIX_PAUSE_SEC;
		if (!stretch || resumed || !isReachable(last, fix)) {
			stretch = {
				start: fixes.length,
				end: fixes.length,
				moving: 0
			};
			stretches.push(stretch);
		}
		stretch.end++;
		if (moving) stretch.moving++;
		fixes.push(fix);
	});
	const size = (s) => s.end - s.start;
	const priority = (s) => size(s) > MAX_DISPLACED_FIXES ? s.moving + 1 : 0;
	stretches.sort((a, b) => priority(b) - priority(a) || size(b) - size(a));
	const trusted = new Array(fixes.length).fill(false);
	for (const stretch of stretches) {
		const { start, end, moving } = stretch;
		let before = start - 1;
		while (before >= 0 && !trusted[before]) before--;
		let after = end;
		while (after < fixes.length && !trusted[after]) after++;
		const reachable = [];
		for (let k = start; k < end; k++) if (isReachable(fixes[before], fixes[k]) && isReachable(fixes[k], fixes[after])) {
			reachable.push(k);
			before = k;
		}
		if (reachable.length < size(stretch) && (size(stretch) <= MAX_DISPLACED_FIXES || moving <= MAX_DISPLACED_FIXES)) continue;
		for (const k of reachable) trusted[k] = true;
	}
	const cleaned = [...samples];
	fixes.forEach((fix, k) => {
		const s = samples[fix.index];
		if (!trusted[k] && s) cleaned[fix.index] = {
			...s,
			lat: null,
			lon: null,
			gpsValid: false
		};
	});
	return cleaned;
}
/**
* Reconstructs continuous local ENU trajectory, complementary-filtered ISO 8855 yaw
* (CCW from +East), cumulative distance, and C0 loop-closed tunnel dead-reckoning.
*
* A dead-reckoned path with no known starting position (before the first fix, or after a recording
* gap without one) is moved as a whole to end at the next fix, and turned to the first GPS heading.
* Impossible GPS jumps are treated as rows without a fix.
*/
function reconstructKinematics(input) {
	const samples = dropImpossibleFixes(input);
	const firstValid = samples.find((s) => s.gpsValid && s.lat !== null && s.lon !== null);
	const origin = firstValid && firstValid.lat !== null && firstValid.lon !== null ? {
		lat: firstValid.lat,
		lon: firstValid.lon
	} : {
		lat: 0,
		lon: 0
	};
	const points = [];
	let prevX = 0;
	let prevY = 0;
	let prevYaw = 0;
	let yawInitialized = false;
	/** True once a fix was seen, until the next recording gap. */
	let positionKnown = false;
	/** Dead-reckoned rows waiting for a fix. `anchored`: they start from a known position. */
	let tunnel = null;
	/** A path moved onto its first fix whose heading is still arbitrary. */
	let unaligned = null;
	for (let i = 0; i < samples.length; i++) {
		const s = samples[i];
		if (!s) continue;
		const dt = s.dtSec > 0 ? s.dtSec : .2;
		const isGap = s.isGap && i > 0;
		if (isGap) {
			yawInitialized = false;
			positionKnown = false;
			unaligned = null;
			if (tunnel?.anchored) tunnel = null;
		}
		const yawPred = isGap || i === 0 ? prevYaw : normalizeAngle(prevYaw + s.omegaZ * dt);
		const travelM = isGap || i === 0 || s.speedOneSided ? 0 : s.speedMs * dt;
		const base = {
			sampleIndex: s.sampleIndex ?? i,
			elapsedSec: s.elapsedSec,
			dtSec: dt,
			isGap,
			speedMs: s.speedMs,
			distM: 0
		};
		if (!s.gpsValid || s.lat === null || s.lon === null) {
			tunnel ??= {
				start: i,
				anchored: positionKnown
			};
			prevX += travelM * Math.cos(yawPred);
			prevY += travelM * Math.sin(yawPred);
			prevYaw = yawPred;
			points.push({
				...base,
				x: prevX,
				y: prevY,
				lat: 0,
				lon: 0,
				yawRad: yawPred,
				isTunnelDr: true,
				gpsValid: false
			});
			continue;
		}
		const enu = wgs84ToEnu(s.lat, s.lon, origin);
		let hasStep = i > 0 && !isGap;
		if (tunnel) {
			const errX = enu.x - (prevX + travelM * Math.cos(yawPred));
			const errY = enu.y - (prevY + travelM * Math.sin(yawPred));
			const length = i - tunnel.start;
			for (let k = tunnel.start; k < i; k++) {
				const pt = points[k];
				if (!pt) continue;
				const share = tunnel.anchored ? (k - tunnel.start + 1) / (length + 1) : 1;
				pt.x += errX * share;
				pt.y += errY * share;
			}
			if (!tunnel.anchored) {
				hasStep = false;
				if (!isGap) unaligned = {
					start: tunnel.start,
					end: i,
					pivot: enu
				};
			}
			prevX = points[i - 1]?.x ?? enu.x;
			prevY = points[i - 1]?.y ?? enu.y;
			tunnel = null;
		}
		const dx = hasStep ? enu.x - prevX : 0;
		const dy = hasStep ? enu.y - prevY : 0;
		let yaw = yawPred;
		if (s.speedMs > MIN_GPS_YAW_SPEED_MS && Math.hypot(dx, dy) > MIN_GPS_YAW_DISP_M) {
			const gpsYaw = Math.atan2(dy, dx);
			if (!yawInitialized) {
				yaw = gpsYaw;
				yawInitialized = true;
				if (unaligned) alignPath(points, unaligned, gpsYaw);
				for (let k = i - 1; k >= (unaligned?.end ?? 0); k--) {
					const prevPt = points[k];
					if (!prevPt || prevPt.isGap) break;
					prevPt.yawRad = gpsYaw;
				}
				unaligned = null;
			} else yaw = normalizeAngle(yawPred + ALPHA_GPS * shortestAngleDelta(yawPred, gpsYaw));
		}
		points.push({
			...base,
			x: enu.x,
			y: enu.y,
			lat: s.lat,
			lon: s.lon,
			yawRad: yaw,
			isTunnelDr: false,
			gpsValid: true
		});
		prevX = enu.x;
		prevY = enu.y;
		prevYaw = yaw;
		positionKnown = true;
	}
	let distM = 0;
	points.forEach((pt, i) => {
		const s = samples[i];
		const prev = points[i - 1];
		if (prev && s && !pt.isGap && !s.speedOneSided && s.speedMs * 3.6 >= MIN_DISTANCE_SPEED_KMH) distM += Math.hypot(pt.x - prev.x, pt.y - prev.y);
		pt.distM = distM;
		if (!pt.gpsValid) {
			const wgs = enuToWgs84(pt.x, pt.y, origin);
			pt.lat = wgs.lat;
			pt.lon = wgs.lon;
		}
	});
	return {
		origin,
		points
	};
}
/** Turns a path around the fix it ends at, so that its last heading becomes `yawRad`. */
function alignPath(points, path, yawRad) {
	const delta = shortestAngleDelta(points[path.end - 1]?.yawRad ?? yawRad, yawRad);
	const cos = Math.cos(delta);
	const sin = Math.sin(delta);
	for (let k = path.start; k < path.end; k++) {
		const pt = points[k];
		if (!pt) continue;
		const dx = pt.x - path.pivot.x;
		const dy = pt.y - path.pivot.y;
		pt.x = path.pivot.x + dx * cos - dy * sin;
		pt.y = path.pivot.y + dx * sin + dy * cos;
		pt.yawRad = normalizeAngle(pt.yawRad + delta);
	}
}
// src/core/calibration.ts
var GRAVITY$1 = 9.80665;
var DEG_TO_RAD$1 = Math.PI / 180;
/** Share of the apparent slope that the tracker takes in per sample. */
var ALPHA_GRADE = .025;
var MAX_TARE_SAMPLES = 25;
var MIN_TARE_SAMPLES = 10;
var MAX_TARE_WINDOW_SEC = 30;
/** An incomplete compensated pair repeats the last complete one for this long (1 s), then reads 0. */
var MAX_HELD_COMPENSATED_ROWS = 5;
/**
* Single boundary between raw/LABSIS telemetry and ISO 8855 / SI units.
*
* ISO 8855 conventions:
* - `+ax`: forward acceleration (`+compensatedLonG * g`) | `-ax`: braking
* - `+ay`: left turn (`-compensatedLatG * g`) | `-ay`: right turn
* - `+omegaZ`: counter-clockwise yaw rate in `rad/s`
* - `omegaY` (pitch): `-gyro_x` | `omegaX` (roll): `+gyro_y`, from the LABSIS PCB axes
*/
function calibrateSamples(rawPoints, options = {}) {
	const profile = options.profile ?? "labsis_v22_export";
	const mode = options.mode ?? "auto";
	if (rawPoints.length === 0) return {
		samples: [],
		stats: {
			method: profile === "generic_iso" ? "passthrough_iso" : "stationary_tare",
			tareCount: 0,
			biasRollX: 0,
			initialPitchBiasY: 0,
			biasGyroX: 0,
			biasGyroY: 0,
			biasGyroZ: 0
		}
	};
	if (profile === "generic_iso" && mode !== "recalibrate_raw") return {
		samples: rawPoints.map((p) => {
			const roadGradePct = p.roadGradePct ?? 0;
			return {
				ax: p.accelX * GRAVITY$1,
				ay: p.accelY * GRAVITY$1,
				az: p.accelZ * GRAVITY$1,
				...p.gyroX !== void 0 ? { omegaX: p.gyroX * DEG_TO_RAD$1 } : {},
				...p.gyroY !== void 0 ? { omegaY: p.gyroY * DEG_TO_RAD$1 } : {},
				omegaZ: p.gyroZ * DEG_TO_RAD$1,
				speedMs: p.speed / 3.6,
				roadGradePct,
				pitchSlopeRad: Math.atan(roadGradePct / 100),
				elapsedSec: p.elapsedSec ?? 0,
				dtSec: p.dtSec ?? .2,
				isGap: p.isGap ?? false,
				lat: p.lat,
				lon: p.lon,
				gpsValid: p.gpsValid ?? (p.lat !== null && p.lon !== null)
			};
		}),
		stats: {
			method: "passthrough_iso",
			tareCount: 0,
			biasRollX: 0,
			initialPitchBiasY: 0,
			biasGyroX: 0,
			biasGyroY: 0,
			biasGyroZ: 0
		}
	};
	if (rawPoints.some((p) => p.accelLatCompG !== void 0 && p.accelLonCompG !== void 0) && mode !== "recalibrate_raw") return calibrateFromCsvCompensated(rawPoints);
	const tareRollX = [];
	const tarePitchY = [];
	const tareGyroX = [];
	const tareGyroY = [];
	const tareGyroZ = [];
	let prevGyroX = null;
	let prevGyroY = null;
	let prevGyroZ = null;
	let firstMeasuredSec;
	for (let i = 0; i < rawPoints.length; i++) {
		const p = rawPoints[i];
		if (!p || p.speedEstimated) continue;
		const elapsed = p.elapsedSec ?? i * .2;
		firstMeasuredSec ??= elapsed;
		if (elapsed - firstMeasuredSec > MAX_TARE_WINDOW_SEC || tareRollX.length >= MAX_TARE_SAMPLES) break;
		if (p.speed >= .8) break;
		const normA = Math.hypot(p.accelX, p.accelY, p.accelZ);
		const gx = p.gyroX ?? 0;
		const gy = p.gyroY ?? 0;
		const gz = p.gyroZ;
		const gyroStable = prevGyroZ === null || Math.abs(gx - (prevGyroX ?? 0)) < .5 && Math.abs(gy - (prevGyroY ?? 0)) < .5 && Math.abs(gz - prevGyroZ) < .5;
		prevGyroX = gx;
		prevGyroY = gy;
		prevGyroZ = gz;
		if (Math.abs(p.accelX) < .35 && Math.abs(p.accelY) < .35 && normA >= .85 && normA <= 1.15 && gyroStable) {
			tareRollX.push(p.accelX);
			tarePitchY.push(p.accelY);
			if (p.gyroX !== void 0) tareGyroX.push(p.gyroX);
			if (p.gyroY !== void 0) tareGyroY.push(p.gyroY);
			tareGyroZ.push(gz);
		}
	}
	let method;
	let biasRollX = 0;
	let initialPitchBiasY = 0;
	let biasGyroX = 0;
	let biasGyroY = 0;
	let biasGyroZ = 0;
	const tareCount = tareRollX.length;
	if (tareCount >= MIN_TARE_SAMPLES) {
		method = "stationary_tare";
		biasRollX = mean(tareRollX);
		initialPitchBiasY = mean(tarePitchY);
		biasGyroX = mean(tareGyroX);
		biasGyroY = mean(tareGyroY);
		biasGyroZ = mean(tareGyroZ);
	} else {
		method = "moving_median_tare";
		const startupPitchSamples = [];
		const startupRollSamples = [];
		const allPitchSamples = [];
		const allRollSamples = [];
		for (let i = 1; i < rawPoints.length; i++) {
			const curr = rawPoints[i];
			const prev = rawPoints[i - 1];
			if (!curr || !prev) continue;
			const isGap = curr.isGap ?? false;
			const dt = curr.dtSec ?? .2;
			if (isGap || dt <= 0 || usesEstimatedSpeed(curr, prev)) continue;
			const u = curr.speed / 3.6;
			const duDt = (u - prev.speed / 3.6) / dt;
			if (u > 4 && Math.abs(curr.gyroZ) < 3 && Math.abs(duDt) < 1.5) {
				const omegaZRad = curr.gyroZ * DEG_TO_RAD$1;
				const pitchVal = curr.accelY - duDt / GRAVITY$1;
				const rollVal = curr.accelX + u * omegaZRad / GRAVITY$1;
				allPitchSamples.push(pitchVal);
				allRollSamples.push(rollVal);
				if ((curr.elapsedSec ?? i * .2) <= MAX_TARE_WINDOW_SEC) {
					startupPitchSamples.push(pitchVal);
					startupRollSamples.push(rollVal);
				}
			}
		}
		const useStartup = startupPitchSamples.length >= MIN_TARE_SAMPLES;
		initialPitchBiasY = median(useStartup ? startupPitchSamples : allPitchSamples);
		biasRollX = median(useStartup ? startupRollSamples : allRollSamples);
	}
	const samples = [];
	let dynamicPitchBiasY = initialPitchBiasY;
	let prevSpeedMs = (rawPoints[0]?.speed ?? 0) / 3.6;
	for (let i = 0; i < rawPoints.length; i++) {
		const p = rawPoints[i];
		if (!p) continue;
		const dt = p.dtSec ?? .2;
		const isGap = p.isGap ?? false;
		const speedMs = p.speed / 3.6;
		const gyroZComp = p.gyroZ - biasGyroZ;
		const gpsKinematicG = !isGap && i > 0 && dt > 0 ? (speedMs - prevSpeedMs) / dt / GRAVITY$1 : 0;
		const apparentGravityY = p.accelY - gpsKinematicG;
		if (!isGap && i > 0 && dt > 0 && !usesEstimatedSpeed(p, rawPoints[i - 1]) && Math.abs(gyroZComp) < 8 && Math.abs(gpsKinematicG) < .35 && p.speed > 10 && Math.abs(apparentGravityY - dynamicPitchBiasY) < .25) dynamicPitchBiasY += ALPHA_GRADE * (apparentGravityY - dynamicPitchBiasY);
		const compensatedLonG = p.accelY - dynamicPitchBiasY;
		const compensatedLatG = p.accelX - biasRollX;
		const slopeSin = clamp$1(dynamicPitchBiasY - initialPitchBiasY, -.99, .99);
		const pitchSlopeRad = Math.asin(slopeSin);
		const roadGradePct = Math.tan(pitchSlopeRad) * 100;
		samples.push({
			ax: compensatedLonG * GRAVITY$1,
			ay: -compensatedLatG * GRAVITY$1,
			az: p.accelZ * GRAVITY$1,
			...labsisTiltRates(p, biasGyroX, biasGyroY),
			omegaZ: gyroZComp * DEG_TO_RAD$1,
			speedMs,
			roadGradePct,
			pitchSlopeRad,
			elapsedSec: p.elapsedSec ?? i * .2,
			dtSec: dt,
			isGap,
			lat: p.lat,
			lon: p.lon,
			gpsValid: p.gpsValid ?? (p.lat !== null && p.lon !== null)
		});
		prevSpeedMs = speedMs;
	}
	return {
		samples,
		stats: {
			method,
			tareCount,
			biasRollX,
			initialPitchBiasY,
			biasGyroX,
			biasGyroY,
			biasGyroZ
		}
	};
}
function calibrateFromCsvCompensated(rawPoints) {
	const samples = [];
	const startupDiffs = [];
	let prevSpeedMs = (rawPoints[0]?.speed ?? 0) / 3.6;
	let heldLonCompG = 0;
	let heldLatCompG = 0;
	let heldRows = 0;
	for (let i = 0; i < rawPoints.length; i++) {
		const p = rawPoints[i];
		if (!p) continue;
		const dt = p.dtSec ?? .2;
		const isGap = p.isGap ?? false;
		const elapsedSec = p.elapsedSec ?? i * .2;
		const speedMs = p.speed / 3.6;
		if (p.accelLonCompG !== void 0 && p.accelLatCompG !== void 0) {
			heldLonCompG = p.accelLonCompG;
			heldLatCompG = p.accelLatCompG;
			heldRows = 0;
		} else if (isGap || ++heldRows > MAX_HELD_COMPENSATED_ROWS) {
			heldLonCompG = 0;
			heldLatCompG = 0;
		}
		const lonCompG = heldLonCompG;
		const latCompG = heldLatCompG;
		const roadGradePct = p.roadGradePct ?? 0;
		if (!isGap && i > 0 && dt > 0 && elapsedSec <= MAX_TARE_WINDOW_SEC && speedMs > 4 && !usesEstimatedSpeed(p, rawPoints[i - 1])) {
			const gpsKinematicG = (speedMs - prevSpeedMs) / dt / GRAVITY$1;
			startupDiffs.push(lonCompG - gpsKinematicG);
		}
		samples.push({
			ax: lonCompG * GRAVITY$1,
			ay: -latCompG * GRAVITY$1,
			az: p.accelZ * GRAVITY$1,
			...labsisTiltRates(p),
			omegaZ: p.gyroZ * DEG_TO_RAD$1,
			speedMs,
			roadGradePct,
			pitchSlopeRad: Math.atan(roadGradePct / 100),
			elapsedSec,
			dtSec: dt,
			isGap,
			lat: p.lat,
			lon: p.lon,
			gpsValid: p.gpsValid ?? (p.lat !== null && p.lon !== null)
		});
		prevSpeedMs = speedMs;
	}
	let warning;
	if (startupDiffs.length >= MIN_TARE_SAMPLES) {
		const avgDiff = mean(startupDiffs);
		if (Math.abs(avgDiff) > .08) warning = `Systematic divergence between accel_lon_comp_g and du/dt at startup (${avgDiff.toFixed(3)} G)`;
	}
	return {
		samples,
		stats: {
			method: "csv_compensated",
			tareCount: 0,
			biasRollX: 0,
			initialPitchBiasY: 0,
			biasGyroX: 0,
			biasGyroY: 0,
			biasGyroZ: 0,
			...warning !== void 0 ? { warning } : {}
		}
	};
}
/**
* Pitch and roll rates from the PCB frame (X right, Y forward, Z up): gyro X is pitch and gyro Y
* is roll. A missing reading stays unknown.
*/
function labsisTiltRates(p, biasGyroX = 0, biasGyroY = 0) {
	return {
		...p.gyroY !== void 0 ? { omegaX: (p.gyroY - biasGyroY) * DEG_TO_RAD$1 } : {},
		...p.gyroX !== void 0 ? { omegaY: (biasGyroX - p.gyroX) * DEG_TO_RAD$1 } : {}
	};
}
/** The change in speed into a row means nothing if either end of it was estimated. */
function usesEstimatedSpeed(curr, prev) {
	return curr.speedEstimated === true || prev?.speedEstimated === true;
}
function mean(values) {
	if (values.length === 0) return 0;
	let sum = 0;
	for (const v of values) sum += v;
	return sum / values.length;
}
function median(values) {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const mid = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
	return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}
function clamp$1(value, min, max) {
	return Math.max(min, Math.min(max, value));
}
// src/core/loadTransfer.ts
var GRAVITY = 9.80665;
var STEER_DEADZONE_MS = .3;
var STEER_RAMP_SPAN_MS = 1.2;
var STEER_MIN_DENOM_MS = 1;
var DEFAULT_MAX_STEER_RAD = 35 * Math.PI / 180;
/** Lean of an average passenger car, for specs without their own. */
var DEFAULT_ROLL_RAD_PER_G = 5 * Math.PI / 180;
var DEFAULT_PITCH_RAD_PER_G = 1.7 * Math.PI / 180;
/**
* Computes quasi-static 4-wheel vertical tire loads (Fz), Block C low-speed
* kinematic steering angle, body roll/pitch angles, per-wheel horizontal tire
* forces (Fx, Fy), and net yaw moment (N·m).
*
* ISO 8855 sign conventions:
* - `+ax`: forward acceleration | `-ax`: braking
* - `+ay`: left turn | `-ay`: right turn
* - `+omegaZ`: counter-clockwise (left) yaw rate in rad/s
* - `rollRad > 0`: right side down (left turn `+ay`)
* - `pitchRad > 0`: nose down (braking `-ax`)
*/
function computeLoadTransfer(ax, ay, speed, omegaZ, specs) {
	const totalWeight = specs.grossMassKg * GRAVITY;
	const frontStatic = totalWeight * specs.frontWeightRatio;
	const rearStatic = totalWeight - frontStatic;
	const deltaFzLong = specs.grossMassKg * ax * specs.cgHeight / specs.wheelbaseL;
	let fzFront = frontStatic - deltaFzLong;
	let fzRear = rearStatic + deltaFzLong;
	if (fzFront < 0) {
		fzFront = 0;
		fzRear = totalWeight;
	} else if (fzRear < 0) {
		fzRear = 0;
		fzFront = totalWeight;
	}
	const lateralMoment = specs.grossMassKg * ay * specs.cgHeight;
	const deltaFzLatFront = lateralMoment * specs.frontRollShare / specs.trackF;
	const deltaFzLatRear = lateralMoment * (1 - specs.frontRollShare) / specs.trackR;
	const [fzFL, fzFR] = splitAxle(fzFront, deltaFzLatFront);
	const [fzRL, fzRR] = splitAxle(fzRear, deltaFzLatRear);
	const wu = clamp((speed - STEER_DEADZONE_MS) / STEER_RAMP_SPAN_MS, 0, 1);
	const maxSteer = specs.maxSteerRad !== void 0 && Number.isFinite(specs.maxSteerRad) && specs.maxSteerRad > 0 ? specs.maxSteerRad : DEFAULT_MAX_STEER_RAD;
	const denom = Math.max(speed, STEER_MIN_DENOM_MS);
	const steerRad = wu === 0 ? 0 : clamp(Math.atan(specs.wheelbaseL * (omegaZ * wu) / denom), -maxSteer, maxSteer);
	const rollRad = ay / GRAVITY * (specs.rollRadPerG ?? DEFAULT_ROLL_RAD_PER_G);
	const pitchRad = -(ax / GRAVITY) * (specs.pitchRadPerG ?? DEFAULT_PITCH_RAD_PER_G);
	const totalFx = specs.grossMassKg * ax;
	const totalFy = specs.grossMassKg * ay;
	const invWeight = totalWeight > 0 ? 1 / totalWeight : 0;
	const wFL = fzFL * invWeight;
	const wFR = fzFR * invWeight;
	const wRL = fzRL * invWeight;
	const wRR = fzRR * invWeight;
	const fxFL = totalFx * wFL;
	const fxFR = totalFx * wFR;
	const fxRL = totalFx * wRL;
	const fxRR = totalFx * wRR;
	const fyFL = totalFy * wFL;
	const fyFR = totalFy * wFR;
	const fyRL = totalFy * wRL;
	const fyRR = totalFy * wRR;
	const lr = specs.wheelbaseL * specs.frontWeightRatio;
	const lf = specs.wheelbaseL - lr;
	const halfTrackF = specs.trackF * .5;
	const halfTrackR = specs.trackR * .5;
	return {
		fzFL,
		fzFR,
		fzRL,
		fzRR,
		fxFL,
		fxFR,
		fxRL,
		fxRR,
		fyFL,
		fyFR,
		fyRL,
		fyRR,
		yawMoment: lf * (fyFL + fyFR) - lr * (fyRL + fyRR) + halfTrackF * (fxFR - fxFL) + halfTrackR * (fxRR - fxRL),
		steerRad,
		rollRad,
		pitchRad
	};
}
/**
* Splits axle vertical load between left and right wheels while clamping
* lifted wheels at 0 N and shifting the remaining load to the opposite wheel.
*/
function splitAxle(axleFz, deltaLat) {
	const half = axleFz * .5;
	let left = half - deltaLat;
	let right = half + deltaLat;
	if (left < 0) {
		left = 0;
		right = axleFz;
	} else if (right < 0) {
		right = 0;
		left = axleFz;
	}
	return [left, right];
}
function clamp(value, min, max) {
	return Math.max(min, Math.min(max, value));
}
// src/core/vehicleSpecs.ts
/**
* Vehicle specifications adapter. Each value comes from one place, in this order: manual, selected
* car, CSV, catalog entry matched to the CSV car, defaults. A selected car replaces the CSV car.
* Always computes real running mass (`curbMassKg + payloadKg`, default 75 kg; never GVWR)
* and estimates parametric geometry (wheelbase, tracks, CG, weight/roll split) when omitted.
*
* Tests:
*   npx vitest run test/vehicleSpecs.test.ts
*/
/**
* Dimensions of an empty pickup by catalog segment, from manufacturer spec sheets: Toyota Hilux
* double cab (midsize), Ford F-150 2020 SuperCrew 5.5 ft (full size) and Ram 2500 2013 Crew Cab
* 6'4" (heavy duty). Front weight shares come from the front and rear weights of the Ram 1500
* 2019 (full size) and Ram 3500 2027 preliminary (heavy duty, mean of the trucks with a box);
* midsize takes the 0.58 default.
*/
var PICKUP_CLASSES = /* @__PURE__ */ new Map([
	["midsize pickup", {
		wheelbaseL: 3.085,
		trackF: 1.54,
		trackR: 1.55,
		frontWeightRatio: .58
	}],
	["fullsize pickup", {
		wheelbaseL: 3.68,
		trackF: 1.72,
		trackR: 1.72,
		frontWeightRatio: .58
	}],
	["heavy duty pickup", {
		wheelbaseL: 3.8,
		trackF: 1.74,
		trackR: 1.73,
		frontWeightRatio: .59
	}]
]);
/**
* Every other pickup takes the van and pickup class. That includes `Small Pickup`, whose catalog
* cars have wheelbases from 2.82 to 3.26 m, and trucks whose segment names no pickup class.
*/
var OTHER_PICKUP = {
	wheelbaseL: 3.05,
	trackF: 1.66,
	trackR: 1.66,
	frontWeightRatio: .58
};
/**
* Typical roll of the body in degrees per g. Published ranges are 2 to 4 for sports cars, 3 to 6 for
* most passenger cars and 4 to 8 for SUVs (OptimumG, "Bar Talk", table 1), and 3.0 for a Corvette,
* 4.2 for a Camaro Z-28, 5 to 7 for sedans and 7.5 to 8.5 for soft family cars (Milliken & Milliken,
* "Race Car Vehicle Dynamics", as quoted in IJERT 14(4), 2021, table 2). No source was found for
* vans and pickups: they are taken as at least as soft as an SUV.
*/
var ROLL_DEG_PER_G = {
	sports: 3.5,
	passenger: 5,
	small: 5.5,
	suv: 7,
	pickup: 7,
	van: 7.5
};
var DEFAULT_CURB_MASS_KG = 1400;
var DEFAULT_PAYLOAD_KG = 75;
var DEFAULT_POWER_HP = 150;
var DEFAULT_TIRE_SIZE = "205/55 R16";
var DEFAULT_SURFACE_GRIP = .95;
/** Limits of what a road car can be. Anything beyond them is an error in the data. */
var MIN_CURB_MASS_KG = 300;
var MAX_CURB_MASS_KG = 7e3;
var MAX_POWER_HP = 2500;
function isPlausibleCurbMassKg(kg) {
	return kg >= MIN_CURB_MASS_KG && kg <= MAX_CURB_MASS_KG;
}
function isPlausiblePowerHp(hp) {
	return hp <= MAX_POWER_HP;
}
/** The name shown for a catalog car. Many models already contain their brand. */
function formatVehicleName(make = "", model = "") {
	const brand = make.trim();
	const name = model.trim();
	if (!brand || !name) return brand || name;
	return ` ${toWords(name)} `.includes(` ${toWords(brand)} `) ? name : `${brand} ${name}`;
}
/** Lower-case words, so that "Mercedes-Benz" and "MERCEDES BENZ" compare equal. */
function toWords(text) {
	return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}
/**
* Estimates vehicle geometry parameters from catalog `segment`, `body_style`,
* and `drivetrain` when measured values are not supplied.
*/
function estimateVehicleGeometry(segment, bodyStyle, drivetrain) {
	const seg = (segment ?? "").toLowerCase();
	const body = (bodyStyle ?? "").toLowerCase();
	const drive = (drivetrain ?? "").toLowerCase();
	let wheelbaseL = 2.65;
	let trackF = 1.55;
	let trackR = 1.55;
	let cgHeight = .54;
	let maxSteerRad = .6;
	let rollDegPerG = ROLL_DEG_PER_G.passenger;
	const pickup = body.includes("truck") || body.includes("pickup") || seg.includes("pickup") ? PICKUP_CLASSES.get(seg) ?? OTHER_PICKUP : void 0;
	if (pickup) {
		({wheelbaseL, trackF, trackR} = pickup);
		cgHeight = .72;
		maxSteerRad = .62;
		rollDegPerG = ROLL_DEG_PER_G.pickup;
	} else if (body.includes("suv") || seg.includes("suv") || body.includes("crossover") || seg.includes("crossover") || body.includes("off-road")) {
		wheelbaseL = 2.78;
		trackF = 1.62;
		trackR = 1.62;
		cgHeight = .66;
		maxSteerRad = .6;
		rollDegPerG = ROLL_DEG_PER_G.suv;
	} else if (body.includes("van") || body.includes("mpv") || seg.includes("van")) {
		wheelbaseL = 3.05;
		trackF = 1.66;
		trackR = 1.66;
		cgHeight = .72;
		maxSteerRad = .62;
		rollDegPerG = ROLL_DEG_PER_G.van;
	} else if (body.includes("coup") || body.includes("roadster") || body.includes("cabrio") || body.includes("convertible") || seg.includes("sport") || seg.includes("exotic")) {
		wheelbaseL = 2.62;
		trackF = 1.56;
		trackR = 1.58;
		cgHeight = .46;
		maxSteerRad = .56;
		rollDegPerG = ROLL_DEG_PER_G.sports;
	} else if (seg.includes("small") || seg.includes("mini") || seg === "a" || seg === "b") {
		wheelbaseL = 2.5;
		trackF = 1.48;
		trackR = 1.47;
		cgHeight = .52;
		maxSteerRad = .62;
		rollDegPerG = ROLL_DEG_PER_G.small;
	} else if (body.includes("sedan") || body.includes("saloon") || body.includes("wagon") || body.includes("estate") || seg === "d" || seg === "e" || seg.includes("executive") || seg.includes("luxury")) {
		wheelbaseL = 2.82;
		trackF = 1.58;
		trackR = 1.59;
		cgHeight = .52;
		maxSteerRad = .58;
	} else if (body.includes("hatchback") || seg === "c" || seg.includes("compact")) {
		wheelbaseL = 2.65;
		trackF = 1.54;
		trackR = 1.53;
		cgHeight = .53;
		maxSteerRad = .6;
	}
	let frontWeightRatio = .58;
	let frontRollShare = .58;
	if (drive.includes("rwd") || drive.includes("rear")) {
		frontWeightRatio = .51;
		frontRollShare = .52;
	} else if (drive.includes("awd") || drive.includes("4wd") || drive.includes("all")) {
		frontWeightRatio = .55;
		frontRollShare = .55;
	} else if (drive.includes("fwd") || drive.includes("front")) {
		frontWeightRatio = .6;
		frontRollShare = .6;
	}
	if (pickup) frontWeightRatio = pickup.frontWeightRatio;
	return {
		wheelbaseL,
		trackF,
		trackR,
		cgHeight,
		frontWeightRatio,
		frontRollShare,
		maxSteerRad,
		rollDegPerG
	};
}
/**
* Estimates how much the body leans per g, only for display.
*
* Roll starts from the typical value of the body type and follows the car's own dimensions: the
* moment grows with the height of the center of gravity, and the springs resist with the square of
* their distance. Pitch is the same body on the same springs over the wheelbase instead of the
* track, taking anti-dive geometry to help as much as anti-roll bars do in a corner.
*/
function estimateBodyLean(geometry, typical) {
	const track = (geometry.trackF + geometry.trackR) / 2;
	const typicalTrack = (typical.trackF + typical.trackR) / 2;
	const rollRadPerG = typical.rollDegPerG * Math.PI / 180 * (geometry.cgHeight / typical.cgHeight) * (typicalTrack / track) ** 2;
	return {
		rollRadPerG,
		pitchRadPerG: rollRadPerG * (track / geometry.wheelbaseL) ** 2
	};
}
/**
* Resolves unified `VehicleSpecs` from the selected car, the CSV car and explicit overrides.
* Running mass is always `curbMassKg + payloadKg` (never catalog `gross_weight_kg` / GVWR),
* defaulting `payloadKg` to 75 kg. With a selected `catalogEntry`, nothing of the CSV car is used:
* only the payload and the grip still come from the session.
*/
function resolveVehicleSpecs(catalogEntry, sessionMeta, overrides, csvVehicle) {
	const selected = catalogEntry ?? void 0;
	const csv = selected ? void 0 : csvVehicle ?? void 0;
	const match = csv?.match ?? void 0;
	const car = selected ?? match;
	const rejectedValues = [];
	const curbMass = pickPlausible("curbMass", [
		["manual", overrides?.curbMassKg],
		["selected", selected?.weight_kg],
		["csv", csv?.curbMassKg],
		["catalog", match?.weight_kg]
	], isPlausibleCurbMassKg, DEFAULT_CURB_MASS_KG, rejectedValues);
	const curbMassKg = curbMass.value;
	const pilotWeightKg = toNonNegativeNumber(overrides?.pilotWeightKg) ?? toNonNegativeNumber(sessionMeta?.pilotWeightKg) ?? toNonNegativeNumber(sessionMeta?.["pilot_weight_kg"]);
	const passengerWeightKg = toNonNegativeNumber(overrides?.passengerWeightKg) ?? toNonNegativeNumber(sessionMeta?.passengerWeightKg) ?? toNonNegativeNumber(sessionMeta?.["passenger_weight_kg"]);
	const explicitPayload = toNonNegativeNumber(overrides?.payloadKg) ?? toNonNegativeNumber(sessionMeta?.payloadKg) ?? toNonNegativeNumber(sessionMeta?.["payload_kg"]);
	const payloadSource = toNonNegativeNumber(overrides?.payloadKg) !== void 0 || toNonNegativeNumber(overrides?.pilotWeightKg) !== void 0 || toNonNegativeNumber(overrides?.passengerWeightKg) !== void 0 ? "manual" : explicitPayload !== void 0 || pilotWeightKg !== void 0 || passengerWeightKg !== void 0 ? "csv" : "default";
	const payloadKg = explicitPayload !== void 0 ? explicitPayload : pilotWeightKg !== void 0 || passengerWeightKg !== void 0 ? (pilotWeightKg ?? DEFAULT_PAYLOAD_KG) + (passengerWeightKg ?? 0) : DEFAULT_PAYLOAD_KG;
	const grossMassKg = curbMassKg + payloadKg;
	const estimated = estimateVehicleGeometry(car?.segment, car?.body_style, car?.drivetrain);
	const geometry = {
		wheelbaseL: toPositiveNumber(overrides?.wheelbaseL) ?? estimated.wheelbaseL,
		trackF: toPositiveNumber(overrides?.trackF) ?? estimated.trackF,
		trackR: toPositiveNumber(overrides?.trackR) ?? estimated.trackR,
		cgHeight: toPositiveNumber(overrides?.cgHeight) ?? estimated.cgHeight
	};
	const hasMeasuredGeometry = toPositiveNumber(overrides?.wheelbaseL) !== void 0 || toPositiveNumber(overrides?.trackF) !== void 0 || toPositiveNumber(overrides?.trackR) !== void 0 || toPositiveNumber(overrides?.cgHeight) !== void 0 || toPositiveNumber(overrides?.frontWeightRatio) !== void 0 || toPositiveNumber(overrides?.frontRollShare) !== void 0 || toPositiveNumber(overrides?.maxSteerRad) !== void 0;
	const sessionTireSize = selected ? void 0 : toText(sessionMeta?.tireSize) ?? toText(sessionMeta?.["tire_size"]);
	const tire = [
		["manual", overrides?.tireSize],
		["selected", selected?.tire_size],
		["csv", sessionTireSize],
		["catalog", match?.tire_size]
	].find(([, size]) => toText(size) !== void 0);
	const tireSize = toText(tire?.[1]) ?? DEFAULT_TIRE_SIZE;
	const tireRadiusM = toPositiveNumber(overrides?.tireRadiusM) ?? calculateTireRadius(tireSize);
	const power = pickPlausible("power", [
		["manual", overrides?.powerHp],
		["selected", selected?.power_hp],
		["csv", csv?.powerHp],
		["catalog", match?.power_hp]
	], isPlausiblePowerHp, DEFAULT_POWER_HP, rejectedValues);
	const surfaceGrip = toPositiveNumber(overrides?.surfaceGrip) ?? toPositiveNumber(sessionMeta?.surfaceGrip) ?? toPositiveNumber(sessionMeta?.["surface_grip"]) ?? DEFAULT_SURFACE_GRIP;
	const carSource = selected ? "selected" : "catalog";
	const geometrySourceCar = hasMeasuredGeometry ? "manual" : car?.segment || car?.body_style || car?.drivetrain ? carSource : "default";
	const name = overrides?.name ?? toText(csv?.name) ?? toText(formatVehicleName(car?.make, car?.model)) ?? "Unknown Vehicle";
	return {
		id: overrides?.id ?? car?.id,
		name,
		grossMassKg,
		curbMassKg,
		payloadKg,
		powerHp: power.value,
		...geometry,
		...estimateBodyLean(geometry, estimated),
		frontWeightRatio: toPositiveNumber(overrides?.frontWeightRatio) ?? estimated.frontWeightRatio,
		frontRollShare: toPositiveNumber(overrides?.frontRollShare) ?? estimated.frontRollShare,
		maxSteerRad: toPositiveNumber(overrides?.maxSteerRad) ?? estimated.maxSteerRad,
		tireSize,
		tireRadiusM,
		surfaceGrip,
		geometrySource: hasMeasuredGeometry ? "measured" : "estimated",
		drivetrain: car?.drivetrain,
		dragCd: car?.drag_cd,
		segment: car?.segment,
		bodyStyle: car?.body_style,
		torqueNm: car?.torque_nm,
		accel0100S: car?.accel_0_100_s,
		sources: {
			csvCar: selected ? "replaced" : match ? "matched" : csv?.unmatched ?? "not_found",
			curbMass: curbMass.source,
			power: power.source,
			tireSize: tire?.[0] ?? "default",
			geometry: geometrySourceCar,
			payload: payloadSource
		},
		rejectedValues,
		...match?.id !== void 0 ? { matchedCatalogId: match.id } : {}
	};
}
/** The first usable candidate. Impossible ones are reported, except a manual value, which stands. */
function pickPlausible(field, candidates, isPlausible, fallback, rejected) {
	for (const [source, raw] of candidates) {
		const value = toPositiveNumber(raw);
		if (value === void 0) continue;
		if (source !== "manual" && !isPlausible(value)) {
			rejected.push({
				field,
				value,
				from: source
			});
			continue;
		}
		return {
			value,
			source
		};
	}
	return {
		value: fallback,
		source: "default"
	};
}
function toText(value) {
	return typeof value === "string" && value.trim() !== "" ? value : void 0;
}
function toPositiveNumber(value) {
	if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : void 0;
	if (typeof value === "string" && value.trim() !== "") {
		const n = Number(value);
		return Number.isFinite(n) && n > 0 ? n : void 0;
	}
}
function toNonNegativeNumber(value) {
	if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : void 0;
	if (typeof value === "string" && value.trim() !== "") {
		const n = Number(value);
		return Number.isFinite(n) && n >= 0 ? n : void 0;
	}
}
// src/core/pipeline.ts
/**
* End-to-end headless orchestrator (`runTelemetryPipeline`):
* `parseCsv -> resolveVehicleSpecs -> calibrateSamples -> computeDynamicKammLimits
*  -> computeLoadTransfer -> detectIncidents -> computeDrivingSkillPillars -> summary`.
*
* Tests & CLI execution:
*   npx vitest run test/integration/pipeline.test.ts
*   node scripts/runPipeline.ts
*/
var GRAVITY_MS2$1 = 9.80665;
/** Share of rows that may lack a trustworthy IMU reading before the grade is withheld. */
var MAX_IMU_FAULT_SHARE = .01;
/** Columns of the LABSIS v2.2 export that the physics cannot do without. */
var REQUIRED_COLUMNS = [
	"timestamp_ms",
	"lat",
	"lon",
	"speed_kmh",
	"accel_x_raw_g",
	"accel_y_raw_g",
	"accel_z_raw_g",
	"gyro_z_dps"
];
/** The filters are tuned for 5 Hz: a median interval further than this from 0.2 s is refused. */
var RATE_TOLERANCE_SEC = .05;
/** Fewer intervals than this say too little about the sample rate (and can never be graded). */
var MIN_RATE_INTERVALS = 10;
/**
* End-to-end headless telemetry pipeline:
* `parseCsv -> resolveVehicleSpecs -> calibrateSamples -> computeDynamicKammLimits
*  -> computeLoadTransfer -> detectIncidents -> computeDrivingSkillPillars -> summary`
*/
function runTelemetryPipeline(csvText, options = {}) {
	const tripMode = options.tripMode ?? "road";
	const calibrationMode = options.calibrationMode ?? "auto";
	const parsed = parseCsv(csvText);
	assertSupportedInput(parsed);
	const sessionMeta = {
		...parsed.metadata,
		...parsed.sessionVehicleMeta?.pilotWeightKg !== void 0 ? { pilotWeightKg: parsed.sessionVehicleMeta.pilotWeightKg } : {},
		...parsed.sessionVehicleMeta?.passengerWeightKg !== void 0 ? { passengerWeightKg: parsed.sessionVehicleMeta.passengerWeightKg } : {},
		...parsed.sessionVehicleMeta?.payloadKg !== void 0 ? { payloadKg: parsed.sessionVehicleMeta.payloadKg } : {}
	};
	const meta = parsed.sessionVehicleMeta;
	const lookup = (options.catalogEntry ? void 0 : options.findCatalogVehicle)?.({
		catalogId: meta?.catalogId,
		vehicle: meta?.vehicle
	});
	const vehicleSpecs = resolveVehicleSpecs(options.catalogEntry, sessionMeta, options.vehicleOverrides, {
		name: meta?.vehicle,
		curbMassKg: meta?.curbWeightKg,
		powerHp: meta?.powerHp,
		match: lookup?.entry,
		unmatched: !lookup ? "not_searched" : lookup.status === "conflict" ? "conflict" : "not_found"
	});
	const calibration = calibrateSamples(parsed.data, {
		profile: parsed.profile,
		mode: calibrationMode
	});
	const samplesIso = dropImpossibleFixes(calibration.samples.map((s, i) => parsed.speedEstimated[i] ? {
		...s,
		speedEstimated: true,
		speedOneSided: parsed.speedOneSided[i] === true
	} : s));
	const totalDistanceKm = (reconstructKinematics(samplesIso).points.at(-1)?.distM ?? 0) / 1e3;
	const kammLimits = computeDynamicKammLimits(vehicleSpecs, tripMode);
	const theoreticalWeightN = vehicleSpecs.grossMassKg * GRAVITY_MS2$1;
	const loadTransfers = [];
	let maxMassConservationErrorN = 0;
	let movingDurationSec = 0;
	let measuredMovingSec = 0;
	let peakSpeedKmh = 0;
	let peakLatG = 0;
	let peakAccelG = 0;
	let peakBrakeG = 0;
	for (let i = 0; i < samplesIso.length; i++) {
		const s = samplesIso[i];
		if (!s) continue;
		const lt = computeLoadTransfer(s.ax, s.ay, s.speedMs, s.omegaZ, vehicleSpecs);
		loadTransfers.push(lt);
		const totalFz = lt.fzFL + lt.fzFR + lt.fzRL + lt.fzRR;
		const massErr = Math.abs(totalFz - theoreticalWeightN);
		if (massErr > maxMassConservationErrorN) maxMassConservationErrorN = massErr;
		const speedKmh = s.speedMs * 3.6;
		if (speedKmh > peakSpeedKmh) peakSpeedKmh = speedKmh;
		if (!s.isGap && !parsed.gpsTimeFrozen[i] && !parsed.speedOneSided[i] && speedKmh > 2) {
			const stepSec = s.dtSec > 0 ? s.dtSec : .2;
			movingDurationSec += stepSec;
			if (!s.speedEstimated) measuredMovingSec += stepSec;
		}
		if (speedKmh > 5) {
			const axG = s.ax / GRAVITY_MS2$1;
			const ayG = Math.abs(s.ay / GRAVITY_MS2$1);
			if (ayG > peakLatG) peakLatG = ayG;
			if (axG > peakAccelG) peakAccelG = axG;
			if (axG < 0 && Math.abs(axG) > peakBrakeG) peakBrakeG = Math.abs(axG);
		}
	}
	const incidents = detectIncidents(samplesIso, kammLimits);
	const effectiveDistanceKm = computeEffectiveDistanceKm(totalDistanceKm, movingDurationSec);
	const gradeWithheldReasons = [];
	const { missing, dead, frozen, invalid } = parsed.imuRows;
	if (missing + dead + frozen + invalid > (samplesIso.length + invalid) * MAX_IMU_FAULT_SHARE) {
		if (missing > 0) gradeWithheldReasons.push("imu_missing");
		if (dead > 0) gradeWithheldReasons.push("imu_dead");
		if (frozen > 0) gradeWithheldReasons.push("imu_frozen");
		if (invalid > 0) gradeWithheldReasons.push("imu_invalid");
	}
	if (parsed.hasUnbridgedStop) gradeWithheldReasons.push("gps_time_frozen");
	const isSufficientData = gradeWithheldReasons.length === 0 && hasSufficientTelemetry(samplesIso.length, measuredMovingSec);
	const pillars = computeDrivingSkillPillars(samplesIso, incidents, effectiveDistanceKm);
	const overall = computeOverallScore(pillars);
	const totalElapsedSec = samplesIso.length > 0 ? samplesIso[samplesIso.length - 1]?.elapsedSec ?? 0 : 0;
	let extraChannelSeries;
	if (parsed.extraChannels.length > 0 && parsed.data.length > 0) {
		extraChannelSeries = {};
		const sampleCount = parsed.data.length;
		for (const ch of parsed.extraChannels) {
			const arr = new Float32Array(sampleCount);
			for (let i = 0; i < sampleCount; i++) {
				const val = parsed.data[i]?.extras?.[ch];
				arr[i] = val !== void 0 && Number.isFinite(val) ? val : NaN;
			}
			extraChannelSeries[ch] = arr;
		}
	}
	return {
		profile: parsed.profile,
		metadata: parsed.metadata,
		...parsed.sessionVehicleMeta ? { sessionVehicleMeta: parsed.sessionVehicleMeta } : {},
		scalingFactor: parsed.scalingFactor,
		extraChannels: parsed.extraChannels,
		...extraChannelSeries ? { extraChannelSeries } : {},
		vehicleSpecs,
		kammLimits,
		calibrationStats: calibration.stats,
		samplesIso,
		loadTransfers,
		incidents,
		pillars,
		summary: {
			sampleCount: samplesIso.length,
			movingDurationSec,
			measuredMovingSec,
			totalElapsedSec,
			totalDistanceKm,
			effectiveDistanceKm,
			peakSpeedKmh,
			peakLatG,
			peakAccelG,
			peakBrakeG,
			maxMassConservationErrorN,
			incidentCount: incidents.length,
			isSufficientData,
			finalScore: isSufficientData ? overall.score : 0,
			grade: isSufficientData ? overall.grade : "N/A",
			tierLabel: isSufficientData ? overall.tierLabel : "INSUFFICIENT DATA",
			scoringVersion: SCORING_VERSION,
			dataQuality: {
				imuRows: parsed.imuRows,
				estimatedSpeedRows: parsed.speedEstimated.filter(Boolean).length,
				rejectedRows: parsed.rejectedRows,
				repairedTimestampCount: parsed.repairedTimestampCount,
				csvFixRows: parsed.data.filter((p) => p.gpsValid).length,
				gradeWithheldReasons
			}
		},
		rowFaults: {
			imu: parsed.imuFault,
			gpsTimeFrozen: parsed.gpsTimeFrozen
		}
	};
}
/** Rejects, with a message for the user, input that the physics core cannot process. */
function assertSupportedInput(parsed) {
	if (parsed.columns.length === 0) throw new Error("The file is empty.");
	if (parsed.delimiter === ";") throw new Error("The CSV is separated by \";\", as Excel in Portuguese saves it. Load the original file exported by LABSIS v2.2, without opening or saving it in Excel.");
	if (parsed.profile !== "labsis_v22_export") throw new Error("Unsupported format. Only the CSV exported by LABSIS v2.2, recorded at 5 Hz, is accepted.");
	const absent = REQUIRED_COLUMNS.filter((name) => !parsed.columns.includes(name));
	if (absent.length > 0) throw new Error(`Required LABSIS v2.2 columns are missing: ${absent.join(", ")}. Export the session again in LABSIS v2.2.`);
	if (parsed.data.length === 0) {
		const { incompleteRow, invalidValue, spike } = parsed.rejectedRows;
		const rejected = incompleteRow + invalidValue + spike;
		throw new Error("The CSV has no valid row" + (rejected > 0 ? ` (${rejected} rows rejected)` : "") + ". Export the session again in LABSIS v2.2.");
	}
	const intervalSec = medianIntervalSec(parsed.data);
	if (intervalSec !== null && Math.abs(intervalSec - .2) > RATE_TOLERANCE_SEC) throw new Error(`Unsupported sample rate: ${Number((1 / intervalSec).toFixed(2))} Hz detected. Only LABSIS v2.2 at 5 Hz is supported.`);
}
/** Median time between rows, ignoring recording gaps unless every interval is one. */
function medianIntervalSec(data) {
	const all = data.slice(1).map((p, i) => (p.elapsedSec ?? 0) - (data[i]?.elapsedSec ?? 0));
	if (all.length < MIN_RATE_INTERVALS) return null;
	const gapFree = all.filter((dt) => dt <= 1);
	const intervals = (gapFree.length > 0 ? gapFree : all).sort((a, b) => a - b);
	return intervals[intervals.length >> 1] ?? null;
}
// src/core/scoreUncertainty.ts
/**
* Margin of error of a grade. The evaluation of `kamm.ts` and `scoring.ts` is repeated on the same
* trip with small plausible errors taken out of it, each repetition being one trip that could have
* given this recording. The rules of the grade are not copied here, and the grade never changes.
*
* The margin covers the measurement: sensors and unmeasured values of the car. It says nothing about
* the scoring rules, their thresholds or the grip of the road, which is a setting of the user.
*
* Errors are applied to the calibrated samples, so what the calibration removed is not counted again.
*
* Tests:
*   npx vitest run test/scoreUncertainty.test.ts
*/
var GRAVITY_MS2 = 9.80665;
var DEG_TO_RAD = Math.PI / 180;
var MM_PER_INCH = 25.4;
var ERROR_SOURCES = [
	"noise",
	"offset",
	"scale",
	"tilt",
	"speed",
	"car"
];
/**
* One standard deviation of each error, unless it says otherwise.
*
* MPU-6050 values: product specification PS-MPU-6000A-00 rev. 3.3, sections 6.1 and 6.2. A typical
* value (accelerometer) is taken as one standard deviation, and a minimum and maximum (gyroscope) as
* an even spread. "Measured" is on the two recorded trips, with the LABSIS compensation.
*/
var ERROR_SIZES = {
	/**
	* Measured from row to row over 18 stops of at least 5 s, engine and passengers included: the
	* median stop has 0.003 g, 0.1 °/s of yaw and 0.3 °/s of pitch. The sensor alone would give
	* 0.0006 g (400 µg/√Hz over the 2.5 Hz that an average of 200 ms lets through), which is also what
	* the quietest stops have.
	*/
	noiseG: .003,
	noiseYawDps: .1,
	noisePitchDps: .3,
	/** Zero-g change of ±35 mg over 0 to 70 °C, for a board 10 °C away from the calibration. */
	offsetXyG: .005,
	/** No calibration touches this axis. Measured at rest: 0.966 g on both trips instead of 1 g. */
	offsetZG: .034,
	/** Measured at rest, after the calibration: the mean of a stop differs from 0 by about this. */
	offsetYawDps: .1,
	offsetPitchDps: .2,
	/** ±3 % typical, one value per axis. */
	scaleAccel: .03,
	/** ±3 % at most. */
	scaleGyro: .03 / Math.sqrt(3),
	/**
	* What the calibration left of the roll of the board. Measured as the mean of `ay - u * omega` while
	* driving: 0.018 g and -0.034 g, which is 1.5°. Of the pitch it leaves 0.002 g.
	*/
	rollRad: .027,
	pitchRad: .002,
	/** Board turned on the floor. Measured as the share of `ax` that shows up in `ay`: 0.022, -0.036. */
	yawRad: .03,
	/**
	* Slope and camber of the road that the calibration did not follow. Measured as the spread of the
	* means over 10 s of `ax - du/dt` (0.031 and 0.026 g) and `ay - u * omega` (0.018 and 0.030 g). The
	* means of neighbouring 10 s are correlated by 0.4 to 0.9, about what a drift over 20 s gives.
	*/
	slopeRad: .027,
	driftSec: 20,
	/** u-blox NEO-6 data sheet GPS.G6-HW-09005: 0.1 m/s for half of the readings. */
	speedMs: .15,
	/** GPS speed is late by 0.1 to 0.3 s (finding A-32): an even spread, always late. */
	speedLagSec: [.1, .3],
	/**
	* Mass and power of a car that is known. A catalog mass may or may not include the driver of 75 kg
	* of Regulation (EU) 1230/2012, and UN Regulation 85 allows 5 % of the power.
	*/
	knownMassKg: 75 / Math.sqrt(12),
	knownPower: .05 / Math.sqrt(3),
	/** Tires of a known car: spread between the versions of one model in the catalog (since 2005). */
	knownTireWidth: .03,
	knownTireRadius: .008,
	/** Default values: distance to them (as a logarithm) of the cars of the catalog since 2005. */
	defaultMass: .25,
	defaultPower: .55,
	defaultTireWidth: .13,
	defaultTireRadius: .085,
	/** Typed in LABSIS as the weight of the people: 7 kg of luggage each, as in the same regulation. */
	typedPayloadKg: 7,
	/** Nobody said who was in the car: the recorded trips have 75 and 150 kg. */
	defaultPayloadKg: 37.5
};
/** The most common classes of the catalog since 2005, for a car of unknown class. */
var CAR_CLASSES = [
	{
		share: .2,
		segment: "Compact",
		bodyStyle: "Hatchback",
		drivetrain: "FWD"
	},
	{
		share: .2,
		segment: "Medium SUV",
		bodyStyle: "SUV",
		drivetrain: "AWD"
	},
	{
		share: .15,
		segment: "Small",
		bodyStyle: "Hatchback",
		drivetrain: "FWD"
	},
	{
		share: .15,
		segment: "Medium",
		bodyStyle: "Wagon",
		drivetrain: "FWD"
	},
	{
		share: .15,
		segment: "Medium Premium",
		bodyStyle: "Sedan",
		drivetrain: "RWD"
	},
	{
		share: .15,
		segment: "Coupe",
		bodyStyle: "Coupé",
		drivetrain: "RWD"
	}
];
var GRADES = [
	"A+",
	"A",
	"B",
	"C",
	"D"
];
var DEFAULT_SEED = 90;
/** Found by the coverage on trips with a known truth: see `findInterval` and the README. */
var UPWARD_REACH = 2;
/** A grade inside the interval with less than this is a contradiction. */
var MIN_GRADE_SHARE = .01;
/** Repeats the evaluation step by step, so that a worker can stop in between. */
function createUncertaintyJob(input, options = {}) {
	if (!input.summary.isSufficientData) return null;
	const { repetitions = 400, sourceRepetitions = 100 } = options;
	const { seed = DEFAULT_SEED, amplitude = 1 } = options;
	const evaluate = createEvaluator(input);
	const shown = input.summary.finalScore;
	const lowest = findLowestPillars(input);
	const recorded = evaluate(createRandom(seed, 0), [], 0);
	const cut = (pillars) => pillars.map((score, k) => Math.max(lowest[k], Math.min(100, score)));
	/** As far on the other side of the recording, and further upwards: see `findInterval`. */
	const mirror = (pillars) => pillars.map((score, k) => {
		const distance = recorded[k] - score;
		return recorded[k] + (distance > 0 ? UPWARD_REACH : 1) * distance;
	});
	const together = [];
	const alone = ERROR_SOURCES.map((source) => ({
		source,
		sum: 0
	}));
	const total = repetitions + (sourceRepetitions > 0 ? alone.length * sourceRepetitions : 0);
	let done = 0;
	return {
		step() {
			if (done < total) {
				if (done < repetitions) together.push(evaluate(createRandom(seed, done), ERROR_SOURCES, amplitude));
				else {
					const k = done - repetitions;
					const entry = alone[Math.floor(k / sourceRepetitions)];
					const pillars = evaluate(createRandom(seed, repetitions + k % sourceRepetitions), [entry.source], amplitude);
					for (const side of [pillars, mirror(pillars)]) entry.sum += Math.abs(toScore(cut(side)) - shown);
				}
				done += 1;
			}
			return done >= total;
		},
		result() {
			if (done < total) return null;
			const repeated = together.map(cut);
			const mirrored = together.map((pillars) => cut(mirror(pillars)));
			const scores = repeated.map(toScore);
			const mirroredScores = mirrored.map(toScore);
			const interval = findInterval(shown, scores, mirroredScores);
			const main = alone.reduce((a, b) => b.sum > a.sum ? b : a);
			return {
				score: shown,
				interval,
				pillars: input.pillars.map(({ score }, k) => findInterval(score, repeated.map((pillars) => pillars[k]), mirrored.map((pillars) => pillars[k]))),
				gradeProbabilities: findGradeProbabilities(interval, [...scores, ...mirroredScores]),
				mainSource: main.sum > 0 && interval.low < interval.high ? main.source : null,
				repetitions
			};
		}
	};
}
/** The whole calculation at once. `null` for a trip without a grade. */
function estimateScoreUncertainty(input, options) {
	const job = createUncertaintyJob(input, options);
	while (job && !job.step());
	return job?.result() ?? null;
}
/**
* The interval from the 5th to the 95th percentile, of the repetitions and of their mirror image,
* whichever reaches further.
*
* The recording already holds one set of errors, and the repetitions add another. Both push quiet
* driving over a threshold more often than they hide an incident, so the repetitions lie too low and
* the percentiles alone often leave out the true score. How far they fall below the recording tells
* how far the recording may have fallen below the truth. The first set of errors costs more than the
* second one, because close events merge, so upwards that distance counts `UPWARD_REACH` times.
*
* The mirror image is taken of the pillars before their lowest score applies. A pillar that is at its
* lowest in every repetition would otherwise look certain, however far the errors moved it.
*/
function findInterval(score, repeated, mirrored) {
	const tail = .09999999999999998 / 2;
	const [p05 = score, p95 = score] = findPercentiles(repeated, tail);
	const [m05 = score, m95 = score] = findPercentiles(mirrored, tail);
	return {
		low: Math.min(score, p05, m05),
		high: Math.max(score, p95, m95, Math.min(100, score + UPWARD_REACH * (score - p05)))
	};
}
/** The lower and the upper one, both rounded outwards. */
function findPercentiles(values, tail) {
	const sorted = [...values].sort((a, b) => a - b);
	const last = sorted.length - 1;
	return sorted.length === 0 ? [] : [sorted[Math.floor(tail * last)], sorted[Math.ceil((1 - tail) * last)]];
}
/**
* From the same scores as the interval. Empty when a grade inside the interval was hardly ever
* reached: the two would contradict each other, and the probabilities are the weaker ones.
*/
function findGradeProbabilities(interval, scores) {
	const counts = new Map(GRADES.map((grade) => [grade, 0]));
	for (const score of scores) counts.set(toGrade(score), counts.get(toGrade(score)) + 1);
	const best = GRADES.indexOf(toGrade(interval.high));
	const worst = GRADES.indexOf(toGrade(interval.low));
	if (GRADES.slice(best, worst + 1).some((grade) => counts.get(grade) < MIN_GRADE_SHARE * scores.length)) return [];
	return GRADES.map((grade) => ({
		grade,
		probability: counts.get(grade) / scores.length
	}));
}
function rate(pillars) {
	return computeOverallScore(pillars.map((score) => ({
		name: "",
		desc: "",
		score,
		grade: "",
		color: ""
	})));
}
var toScore = (pillars) => rate(pillars).score;
var toGrade = (score) => rate([score]).grade;
/** The lowest scores there are, from more incidents of each category than any trip has. */
function findLowestPillars(input) {
	const worst = Object.values(PILLAR_CATEGORY_MAP).flat().map((category) => ({
		category,
		points: 1e6
	}));
	return computeDrivingSkillPillars(input.samplesIso, worst).map((p) => p.score);
}
/** Each repetition has numbers of its own, so that a source gets the same ones in any company. */
function createRandom(seed, repetition) {
	let state = Math.imul(seed + 1, 2654435761) ^ Math.imul(repetition + 1, 2246822507);
	let spare = null;
	const uniform = () => {
		state = state + 1831565813 | 0;
		let mixed = Math.imul(state ^ state >>> 15, 1 | state);
		mixed ^= mixed + Math.imul(mixed ^ mixed >>> 7, 61 | mixed);
		return ((mixed ^ mixed >>> 14) >>> 0) / 2 ** 32;
	};
	const normal = () => {
		if (spare !== null) {
			const value = spare;
			spare = null;
			return value;
		}
		for (;;) {
			const u = 2 * uniform() - 1;
			const v = 2 * uniform() - 1;
			const s = u * u + v * v;
			if (s === 0 || s >= 1) continue;
			const factor = Math.sqrt(-2 * Math.log(s) / s);
			spare = v * factor;
			return u * factor;
		}
	};
	return {
		uniform,
		normal
	};
}
function createEvaluator(input) {
	const { samplesIso, vehicleSpecs, tripMode, summary } = input;
	const buffer = samplesIso.map((sample) => ({ ...sample }));
	return (random, sources, amplitude) => {
		const share = perturbSamples(samplesIso, buffer, random, sources, amplitude);
		const specs = sources.includes("car") ? varyCar(vehicleSpecs, random, amplitude) : vehicleSpecs;
		const incidents = detectIncidents(buffer, computeDynamicKammLimits(specs, tripMode));
		const distanceKm = computeEffectiveDistanceKm(summary.totalDistanceKm * share, summary.movingDurationSec);
		return computeDrivingSkillPillars(buffer, incidents, distanceKm, false).map((p) => p.score);
	};
}
/**
* Writes to `out` the trip without one set of errors. Returns its distance as a share of the
* recorded one. A negative amplitude adds the errors instead, which is how tests make a recording.
*/
function perturbSamples(samples, out, { uniform, normal }, sources, amplitude) {
	const E = ERROR_SIZES;
	const size = (source, value) => sources.includes(source) ? value * amplitude : 0;
	const constant = (source, value) => normal() * size(source, value);
	const offsetX = constant("offset", E.offsetXyG * GRAVITY_MS2);
	const offsetY = constant("offset", E.offsetXyG * GRAVITY_MS2);
	const offsetZ = constant("offset", E.offsetZG * GRAVITY_MS2);
	const offsetYaw = constant("offset", E.offsetYawDps * DEG_TO_RAD);
	const offsetPitch = constant("offset", E.offsetPitchDps * DEG_TO_RAD);
	const scaleX = 1 + constant("scale", E.scaleAccel);
	const scaleY = 1 + constant("scale", E.scaleAccel);
	const scaleZ = 1 + constant("scale", E.scaleAccel);
	const scaleYaw = 1 + constant("scale", E.scaleGyro);
	const scalePitch = 1 + constant("scale", E.scaleGyro);
	const pitch = constant("tilt", E.pitchRad);
	const roll = constant("tilt", E.rollRad);
	const yaw = constant("tilt", E.yawRad);
	const [minLag, maxLag] = E.speedLagSec;
	const lagSec = size("speed", minLag + (maxLag - minLag) * uniform());
	const noise = size("noise", E.noiseG * GRAVITY_MS2);
	const noiseYaw = size("noise", E.noiseYawDps * DEG_TO_RAD);
	const noisePitch = size("noise", E.noisePitchDps * DEG_TO_RAD);
	const slope = size("tilt", E.slopeRad);
	const speed = size("speed", E.speedMs);
	let slopeX = normal();
	let slopeY = normal();
	let speedDrift = normal();
	let recorded = 0;
	let corrected = 0;
	for (let i = 0; i < samples.length; i++) {
		const from = samples[i];
		const to = out[i];
		const keep = Math.exp(-Math.max(0, from.dtSec) / E.driftSec);
		const renew = Math.sqrt(1 - keep * keep);
		if (slope !== 0) {
			slopeX = keep * slopeX + renew * normal();
			slopeY = keep * slopeY + renew * normal();
		}
		if (speed !== 0) speedDrift = keep * speedDrift + renew * normal();
		const ax = (from.ax - offsetX - (noise && noise * normal())) / scaleX;
		const ay = (from.ay - offsetY - (noise && noise * normal())) / scaleY;
		const az = (from.az - offsetZ - (noise && noise * normal())) / scaleZ;
		to.ax = ax - (pitch + slope * slopeX) * az + yaw * ay;
		to.ay = ay - (roll + slope * slopeY) * az - yaw * ax;
		to.az = az;
		to.omegaZ = (from.omegaZ - offsetYaw - (noiseYaw && noiseYaw * normal())) / scaleYaw;
		if (from.omegaY !== void 0) to.omegaY = (from.omegaY - offsetPitch - (noisePitch && noisePitch * normal())) / scalePitch;
		to.speedMs = from.speedMs > 0 ? Math.max(0, from.speedMs + lagSec * from.ax + speed * speedDrift) : 0;
		recorded += from.speedMs * from.dtSec;
		corrected += to.speedMs * from.dtSec;
	}
	return recorded > 0 ? corrected / recorded : 1;
}
/** The car with other plausible values. One that the user typed is a fact and stays. */
function varyCar(specs, { uniform, normal }, amplitude) {
	const E = ERROR_SIZES;
	const from = (key) => specs.sources?.[key] ?? "default";
	/** Drawn even when it is not used, so that a source does not change the numbers of the others. */
	const draw = (source, known, unknown) => normal() * amplitude * (source === "manual" ? 0 : source === "default" ? unknown : known);
	const massSource = from("curbMass");
	const curbMassKg = massSource === "default" ? specs.curbMassKg * Math.exp(draw(massSource, 0, E.defaultMass)) : specs.curbMassKg + draw(massSource, E.knownMassKg, 0);
	const powerFactor = Math.exp(draw(from("power"), E.knownPower, E.defaultPower));
	const payloadKg = Math.max(0, specs.payloadKg + draw(from("payload"), E.typedPayloadKg, E.defaultPayloadKg));
	const widthFactor = Math.exp(draw(from("tireSize"), E.knownTireWidth, E.defaultTireWidth));
	const radiusFactor = Math.exp(draw(from("tireSize"), E.knownTireRadius, E.defaultTireRadius));
	const tireSize = widthFactor === 1 && radiusFactor === 1 ? specs.tireSize : describeTire(parseAverageTireWidthMm(specs.tireSize) * widthFactor, calculateTireRadius(specs.tireSize) * radiusFactor);
	let classPick = uniform();
	const isOtherClass = uniform() < Math.abs(amplitude);
	const carClass = from("geometry") === "default" && isOtherClass ? CAR_CLASSES.find(({ share }) => (classPick -= share) < 0) : void 0;
	return {
		...specs,
		curbMassKg,
		payloadKg,
		grossMassKg: curbMassKg + payloadKg,
		powerHp: specs.powerHp * powerFactor,
		...specs.accel0100S !== void 0 ? { accel0100S: specs.accel0100S / powerFactor } : {},
		tireSize,
		...carClass ? {
			segment: carClass.segment,
			bodyStyle: carClass.bodyStyle,
			drivetrain: carClass.drivetrain
		} : {}
	};
}
/** A size on a 16 inch rim with this width and radius, which is how the limits take a tire. */
function describeTire(widthMm, radiusM) {
	const width = Math.round(Math.min(385, Math.max(125, widthMm)));
	const sidewallMm = radiusM * 1e3 - 16 * MM_PER_INCH / 2;
	return `${width}/${Math.round(Math.min(95, Math.max(20, 100 * sidewallMm / width)))} R16`;
}
// src/ui/gradeLabel.ts
/**
* Text shown next to a grade: its scoring version, and that it is provisional until the
* thresholds are validated with labelled drives. Its margin of error, once that is calculated.
* Without a grade, the reason why there is none.
*
* Tests:
*   npx vitest run test/ui/gradeLabel.test.ts
*/
var WITHHELD_LABELS = {
	imu_missing: "missing IMU readings",
	imu_dead: "accelerometer at 0 g",
	imu_frozen: "IMU stuck",
	imu_invalid: "invalid IMU readings",
	gps_time_frozen: "GPS time stopped or missing",
	few_samples: `fewer than ${MIN_SUFFICIENT_SAMPLES} samples (5 min)`
};
/** Every condition that keeps this trip from having a grade. Empty when there is one. */
function missingGradeReason(summary) {
	return findGradeBlockers(summary).map((blocker) => describeBlocker(blocker, summary.movingDurationSec)).join(", ");
}
function describeBlocker(blocker, movingSec) {
	if (blocker !== "little_movement") return WITHHELD_LABELS[blocker];
	return `less than 120 s of movement` + (movingSec >= 120 ? " with measured speed" : "");
}
var MARGIN_SCOPE = "The margin covers the measurement, not whether the score itself is valid: it is still provisional.";
var SOURCE_LABELS = {
	noise: "sensor noise",
	offset: "sensor offset",
	scale: "sensor scale",
	tilt: "tilt of the board and the road",
	speed: "GPS speed",
	car: "car values that were not measured"
};
/** The same of a report, where a protected one has no probabilities. */
function describeResult({ interval, gradeProbabilities, mainSource }) {
	return [
		interval.low === interval.high ? "Margin of error (90%): the expected measurement errors do not change this score." : `Margin of error (90%): score between ${interval.low} and ${interval.high}.`,
		...gradeProbabilities ? [gradeProbabilities.length > 0 ? `Probability of each grade: ${describeProbabilities(gradeProbabilities)}.` : "With so many events near the limits, the probabilities of each grade are not reliable."] : [],
		...mainSource ? [`Largest source of error: ${SOURCE_LABELS[mainSource]}.`] : [],
		MARGIN_SCOPE
	];
}
/** Every grade, the likely and the unlikely ones, in whole percent. */
function describeProbabilities(probabilities) {
	return probabilities.map(({ grade, probability }) => {
		const percent = Math.round(probability * 100);
		return `${grade} ${percent === 0 && probability > 0 ? "<1" : percent === 100 && probability < 1 ? ">99" : percent}%`;
	}).join(", ");
}
// src/ui/ghostLabels.ts
/** `2.3 s`, or `1 min 05 s` from a minute on. */
function formatSeconds(sec) {
	const abs = Math.abs(sec);
	if (abs < 59.95) return `${abs.toFixed(1)} s`;
	const whole = Math.round(abs);
	return `${Math.floor(whole / 60)} min ${String(whole % 60).padStart(2, "0")} s`;
}
// src/ui/dataQualityPanel.ts
/**
* The section of the side panel that says how far the trip on screen can be trusted: a conclusion
* with its reasons, and every number behind it on demand. It also marks the stretches with
* estimated or missing data on the map. Strings from the CSV are only assigned as `textContent`.
*
* Tests:
*   npx vitest run test/ui/dataQualityPanel.test.ts
*/
var VALUE_LABELS = {
	curbMass: "curb mass",
	power: "power",
	payload: "payload",
	tireSize: "tyres"
};
function count(n, singular, plural) {
	return `${n} ${n === 1 ? singular : plural}`;
}
var rowCount = (n) => count(n, "row", "rows");
/** Rounded down, so that only a complete trip reads 100%. */
function formatShare(share) {
	return `${String(Math.floor(share * 1e3 + 1e-9) / 10)}%`;
}
function rowsWithTime(rows) {
	return `${rowCount(rows)} (${formatSeconds(rows * DEFAULT_DT_SEC)})`;
}
function describeReason(reason, report) {
	const { rows, gps, speed, gaps, unmeasured, imu, needs, vehicle } = report;
	switch (reason) {
		case "some_imu_faults": {
			const { missing, dead, frozen, invalid } = imu.rows;
			return `Motion sensor (IMU) without reliable readings in ${rowsWithTime(missing + dead + frozen + invalid)}.`;
		}
		case "calibration_warning": return "The calibration has a warning: the accelerations may be offset.";
		case "default_vehicle_values": return `Limits calculated with default values: ${vehicle.defaults.map((value) => VALUE_LABELS[value]).join(", ")}.`;
		case "no_gps": return "No measured GPS position.";
		case "low_gps_coverage": return `Only ${formatShare(gps.coverage)} of the rows have a measured GPS position.`;
		case "long_gps_outage": {
			const outageSec = gps.outages.longest ? stretchSec(gps.outages.longest) : 0;
			const unmeasuredSec = unmeasured.longest ? stretchSec(unmeasured.longest) : 0;
			return outageSec > 30 ? `GPS outage of ${formatSeconds(outageSec)} in a row.` : `No GPS or no recording for ${formatSeconds(unmeasuredSec)} in a row.`;
		}
		case "recording_gaps": return `${formatSeconds(gaps.totalSec)} of recording are missing.`;
		case "estimated_speed": return `Speed estimated in ${rowsWithTime(speed.estimatedRows)}.`;
		case "rejected_rows": return `${count(rows.rejectedTotal, "rejected row", "rejected rows")} of ${rows.read}.`;
		case "repaired_times": return `Time repaired in ${rowCount(rows.repairedTimes)}.`;
		default: return `No score: ${describeBlocker(reason, needs.movingSec)}.`;
	}
}
// src/debrief/debriefCore.ts
/**
* The calculations of the app for the LABSIS trip debrief, a Node script that makes a PDF after each
* trip. `scripts/buildDebriefCore.ts` packs this file into one CommonJS file, so that the PDF, the
* Node-RED dashboard and the app give a trip the same score.
*
* It takes what LABSIS has, the CSV of the trip and a row of the table `car_catalog`, and returns
* plain JSON. Nothing is calculated here that `src/core/` or the labels of the app already do.
*
* Tests:
*   npx vitest run test/debriefCore.test.ts
*/
var NUMBERS = [
	"id",
	"power_hp",
	"torque_nm",
	"accel_0_100_s",
	"weight_kg",
	"drag_cd"
];
var TEXTS = [
	"make",
	"model",
	"body_style",
	"segment",
	"drivetrain",
	"tire_size",
	"spec_summary"
];
/** Only the fields that reach the physics. */
function toCatalogEntry(row) {
	if (!row || Object.keys(row).length === 0) return null;
	const entry = {};
	for (const key of NUMBERS) {
		const value = row[key];
		if (value === null || value === void 0 || value === "") continue;
		const number = Number(value);
		if (Number.isFinite(number)) entry[key] = number;
	}
	for (const key of TEXTS) {
		const value = row[key];
		if (typeof value === "string" && value.trim() !== "") entry[key] = value;
	}
	return entry;
}
/** Scores the CSV that LABSIS exports. Throws, with a message for the user, when it is unusable. */
function scoreTrip(csvText, catalogRow) {
	const entry = toCatalogEntry(catalogRow);
	const trip = runTelemetryPipeline(csvText, { findCatalogVehicle: () => entry ? {
		status: "matched",
		entry
	} : { status: "not_found" } });
	const { samplesIso, summary } = trip;
	const { points } = reconstructKinematics(samplesIso);
	const quality = assessDataQuality(trip, packToSoA(points.map((point, i) => {
		const { ax, ay, az, omegaZ, roadGradePct, isGap, speedEstimated } = samplesIso[i];
		return {
			steerRad: 0,
			rollRad: 0,
			pitchRad: 0,
			fzFL: 0,
			fzFR: 0,
			fzRL: 0,
			fzRR: 0,
			ax,
			ay,
			az,
			omegaZ,
			roadGradePct,
			kammIndex: 0,
			isSlip: false,
			...point,
			t: point.elapsedSec,
			yaw: point.yawRad,
			isGap,
			isSpeedEstimated: speedEstimated === true
		};
	})));
	const uncertainty = estimateScoreUncertainty({
		...trip,
		tripMode: "road"
	});
	const { latLimit, accelLimit, brakeLimit } = trip.kammLimits;
	const hasFix = points.some((point) => point.gpsValid);
	const placeAt = new Map(points.map((point) => [point.elapsedSec, point]));
	return {
		scoringVersion: summary.scoringVersion,
		score: summary.isSufficientData ? summary.finalScore : null,
		grade: summary.grade,
		tierLabel: summary.tierLabel,
		noScoreReason: missingGradeReason(summary),
		margin: uncertainty && {
			score: uncertainty.interval,
			mainSource: uncertainty.mainSource,
			text: describeResult(uncertainty)
		},
		pillars: trip.pillars,
		incidents: trip.incidents.map((incident) => {
			const place = hasFix && incident.lat === null ? placeAt.get(incident.elapsedSec) : void 0;
			return place ? {
				...incident,
				lat: place.lat,
				lon: place.lon
			} : incident;
		}),
		limits: {
			latLimit,
			accelLimit,
			brakeLimit
		},
		quality: {
			level: quality.level,
			reasons: quality.reasons.map((reason) => describeReason(reason, quality))
		},
		distanceKm: summary.totalDistanceKm,
		movingSec: summary.movingDurationSec,
		measuredMovingSec: summary.measuredMovingSec,
		peaks: {
			latG: summary.peakLatG,
			accelG: summary.peakAccelG,
			brakeG: summary.peakBrakeG,
			speedKmh: summary.peakSpeedKmh
		}
	};
}
/** The limits of a car on a dry road, for the live dashboard and the columns of the CSV. */
function carLimits(car) {
	const { curbMassKg, powerHp, payloadKg } = car;
	const { latLimit, accelLimit, brakeLimit } = computeDynamicKammLimits(resolveVehicleSpecs(null, payloadKg === void 0 ? null : { payloadKg }, null, {
		curbMassKg,
		powerHp,
		match: toCatalogEntry(car.catalogRow)
	}), "road");
	return {
		latLimit,
		accelLimit,
		brakeLimit
	};
}
exports.SCORING_VERSION = SCORING_VERSION;
exports.carLimits = carLimits;
exports.scoreTrip = scoreTrip;
