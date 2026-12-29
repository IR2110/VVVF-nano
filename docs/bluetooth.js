import {advanceMotion} from "./consist-model.js?v=20261102-immediate";
export const BLE_UUID = {
	service: "8f5a0001-31cd-4850-9c6a-ff7b4c4f6e61",
	command: "8f5a0002-31cd-4850-9c6a-ff7b4c4f6e61",
	stream: "8f5a0003-31cd-4850-9c6a-ff7b4c4f6e61",
	patterns: "8f5a0004-31cd-4850-9c6a-ff7b4c4f6e61",
};
export function encodeConsistMotion(frame) {
	if (!/^[0-9a-f]{16}$/.test(frame.token) || !Array.isArray(frame.coeff) || frame.coeff.length !== 6)
		throw Error("併結指令が不正です");
	const bytes = new Uint8Array(64), view = new DataView(bytes.buffer);
	bytes[0] = 0x4d; bytes[1] = 2;
	view.setInt8(2, frame.notch); view.setInt8(3, frame.display);
	for (let i = 0; i < 8; ++i) bytes[4 + i] = parseInt(frame.token.slice(i * 2, i * 2 + 2), 16);
	view.setUint32(12, frame.sequence, true); view.setUint32(16, frame.at_ms, true);
	view.setFloat32(20, frame.speed, true); view.setFloat32(24, frame.limit, true);
	view.setUint32(28, frame.revision, true); view.setUint32(32, frame.pattern, true);
	frame.coeff.forEach((value, i) => view.setFloat32(36 + i * 4, value, true));
	view.setUint32(60, frame.command ?? 0, true);
	return bytes;
}
const decoder = new TextDecoder(),
	encoder = new TextEncoder();
const MAX_FRAGMENT_BYTES = 65535; // uint16 total length in the on-wire header.
// Radio noise delays packets rather than losing the link. Keep waiting until just
// before the firmware's 3 s control lease (WEB_HEARTBEAT_TIMEOUT_MS) expires.
const LINK_LOST_MS = 2500;
const HEARTBEAT_RETRY_MS = 370;
const STATE_LOST_MS = 3000;
// Stop reconnecting only when it keeps failing, e.g. a board in a reset loop.
const DROP_WINDOW_MS = 60000, MAX_DROPS = 5, MAX_RECONNECTS = 10;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// CRC-16/IBM-3740, identical to ble_check.h. Check complete messages, not
// individual fragments, so an incomplete message never updates the display.
export function frameCheck(kind, bytes) {
	let crc = 0xffff;
	for (let i = -1; i < bytes.length; ++i) {
		let x = (crc >>> 8) ^ (i < 0 ? kind : bytes[i]);
		x ^= x >>> 4;
		crc = ((crc << 8) ^ (x << 12) ^ (x << 5) ^ x) & 0xffff;
	}
	return crc;
}
export function checkedWrite(bytes) {
	if (!bytes.length || bytes.length > 251) throw Error("Bluetooth指令の長さが不正です");
	const out = new Uint8Array(bytes.length + 4);
	out[0] = 0xa5;
	out[1] = bytes.length;
	out.set(bytes, 2);
	new DataView(out.buffer).setUint16(bytes.length + 2, frameCheck(0xa5, bytes), true);
	return out;
}

// A browser GATT promise may never settle, even after a disconnect.
function bounded(operation, signal, ms) {
	return new Promise((resolve, reject) => {
		const cancel = () => {
			clearTimeout(timer);
			reject(Error("Bluetooth接続が切断されました。再接続を試みています。"));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", cancel);
			reject(Error("Bluetooth通信がタイムアウトしました。"));
		}, ms);
		signal.addEventListener("abort", cancel, {once: true});
		Promise.resolve(operation).then(resolve, reject).finally(() => {
			clearTimeout(timer);
			signal.removeEventListener("abort", cancel);
		});
		if (signal.aborted) cancel();
	});
}
// One in-progress frame per kind. A missing/old fragment cannot corrupt a frame.
export class FragmentReader {
	constructor(checked = false) {
		this.frames = new Map();
		this.checked = checked;
	}
	push(view) {
		if (view.byteLength < 8) throw Error("Bluetoothデータが不正です");
		const kind = view.getUint8(0),
			id = view.getUint16(1, true),
			offset = view.getUint16(3, true),
			total = view.getUint16(5, true);
		const bytes = new Uint8Array(
			view.buffer,
			view.byteOffset + 7,
			view.byteLength - 7,
		);
		if (
			kind > 4 ||
			!total ||
			total > MAX_FRAGMENT_BYTES ||
			offset + bytes.length > total
		)
			throw Error("Bluetoothデータが不正です");
		let frame = this.frames.get(kind);
		if (offset === 0) {
			frame = { id, total, offset: 0, bytes: new Uint8Array(total) };
			this.frames.set(kind, frame);
		}
		if (!frame || frame.id !== id) return null;
		if (frame.total !== total || frame.offset !== offset) {
			this.frames.delete(kind);
			return null;
		}
		frame.bytes.set(bytes, offset);
		frame.offset += bytes.length;
		if (frame.offset !== total) return null;
		this.frames.delete(kind);
		if (this.checked && frameCheck(kind, frame.bytes) !== id) return null;
		return { kind, bytes: frame.bytes };
	}
}
export function unpackWave(bytes) {
	if (bytes.length < 4) throw Error("Bluetooth波形データが不正です");
	const size = bytes[0] | (bytes[1] << 8), out = new Uint8Array(size);
	if (size < 32) throw Error("Bluetooth波形データが不正です");
	let offset = 2, written = 0;
	while (offset < bytes.length) {
		const token = bytes[offset++], repeat = token >= 128,
			count = repeat ? token - 128 + 3 : token + 1,
			length = repeat ? 1 : count;
		if (written + count > size || offset + length > bytes.length)
			throw Error("Bluetooth波形データが不正です");
		if (repeat) out.fill(bytes[offset], written, written + count);
		else out.set(bytes.subarray(offset, offset + count), written);
		offset += length;
		written += count;
	}
	if (written !== size) throw Error("Bluetooth波形データが不正です");
	return out;
}
export function decodeBleState(bytes, patterns) {
	const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (v.byteLength !== 92 || v.getUint8(0) !== 1)
		throw Error("状態データが不正です");
	const flags = v.getUint8(1),
		pattern = v.getUint8(2),
		status = v.getUint8(3);
	if (status > 4 || !patterns.some((p) => p.id === pattern))
		throw Error("パターン情報が不正です");
	const s = {
		ready: true,
		web: !!(flags & 1),
		jpt: !!(flags & 2),
		enabled: !!(flags & 4),
		pattern,
		pattern_name: patterns.find((p) => p.id === pattern).name,
		state: ["stop", "power", "brake", "coast", "regen_loss"][status],
		mascon: v.getInt8(4),
		power_notches: v.getUint8(5),
		brake_notches: v.getUint8(6),
		mode: ["none", "async", "carrier_sync", "angle_sync"][v.getUint8(7)],
		fake_dsc_n: v.getInt8(8),
		pulses: v.getUint8(9),
		ratio: v.getUint16(10, true),
	};
	[
		"speed_kmh",
		"speed_hz",
		"frequency_hz",
		"amplitude",
		"neutral_unit_jerk",
		"accel_kmh_s",
		"carrier_hz",
		"spread_hz",
		"load_percent",
	].forEach((key, i) => {
		s[key] = v.getFloat32(12 + i * 4, true);
		if (!Number.isFinite(s[key])) throw Error("状態データが不正です");
	});
	[
		"overruns",
		"updates",
		"control_loops",
		"control_period_min_us",
		"control_period_max_us",
		"control_runtime_max_us",
		"control_late",
		"sample_hz",
		"window_us",
		"fps",
		"faults",
	].forEach((key, i) => (s[key] = v.getUint32(48 + i * 4, true)));
	return s;
}
export async function readBlePatterns(meta, command, run = (fn) => fn(), onBoot, onCheck) {
	let checked;
	const read = async () => {
		const data = await meta.readValue();
		const raw = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
		const text = decoder.decode(raw);
		const page = JSON.parse(text);
		const hasCheck = page?.crc16 !== undefined;
		if (hasCheck) {
			const suffix = ',"crc16":"' + page.crc16 + '"}';
			if (!/^[0-9a-f]{4}$/.test(page.crc16) || !text.endsWith(suffix) ||
				frameCheck(0x50, raw.subarray(0, raw.length - suffix.length)) !== parseInt(page.crc16, 16))
				throw Error("形式情報の通信エラー");
		}
		if (checked !== undefined && checked !== hasCheck) throw Error("形式情報の通信エラー");
		checked = hasCheck;
		return page;
	};
	let page = await run(read);
	if (Array.isArray(page)) {
		if (!page.length) throw Error("パターン情報が不正です");
		onCheck?.(false);
		return page;
	}
	const total = page?.total;
	if (page?.version !== 1 || !Number.isInteger(total) || total < 1 || total > 65536)
		throw Error("パターン情報が不正です");
	const patterns = [];
	for (let index = 0; index < total; ++index) {
		if (index !== 0 || page.pattern?.id !== 0) {
			page = await run(async () => {
				const selector = new Uint8Array([0x50, index & 255, index >> 8]);
				await command.writeValueWithResponse(checked ? checkedWrite(selector) : selector);
				const next = await read();
				if (next?.version !== 1 || next.total !== total || next.pattern?.id !== index)
					throw Error("パターン情報が不正です");
				return next;
			});
		}
		if (page?.version !== 1 || page.total !== total || page.pattern?.id !== index ||
			typeof page.pattern.name !== "string" || !page.pattern.name.length)
			throw Error("パターン情報が不正です");
		if (index === 0 && Number.isInteger(page.boot?.reset_reason)) onBoot?.(page.boot);
		patterns.push(page.pattern);
	}
	onCheck?.(checked);
	return patterns;
}

export class BleTransport {
	constructor(session = crypto.randomUUID()) {
		this.session = session;
		this.client = null;
		this.web = false;
		this.shield = null;
		this.everJoined = false;
		this.checked = false;
		this.joined = false;
		this.onMembership = null;
		this.consist = null;
		this.onJoin = null;
		this.gattQueue = Promise.resolve();
		this.device = null;
		this.command = null;
		this.state = null;
		this.onWave = null;
		this.onState = null;
		this.clockEstimate = null;
		this.patterns = [];
		this.pending = new Map();
		this.request = 0;
		this.reader = new FragmentReader();
		this.reconnectTimer = null;
		this.stateAt = 0;
		this.rx = { since: performance.now(), bytes: 0, waves: 0 };
		this.connecting = null;
		this.generation = 0;
		this.lifetime = new AbortController();
		this.reconnectAttempts = 0;
		this.reconnectPaused = false;
		this.lastDrop = -Infinity;
		this.drops = [];
		this.physicalLink = false;
		this.closed = false;
		this.stream = null;
		this.listener = (e) => {
			if (e.target === this.stream) this.receive(e.target.value);
		};
		this.onDrop = (e) => {
			if (e.target === this.device) this.disconnected(true);
		};
	}
	async connect({choose = false} = {}) {
		if (choose) {
			this.reconnectPaused = false;
			this.lastDrop = -Infinity;
			this.drops = [];
			this.reconnectAttempts = 0;
		}
		if (this.reconnectPaused) return;
		if (choose && !this.device) this.chooseDevice = true;
		this.closed = false;
		if (this.connecting) return this.connecting;
		clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
		this.connecting = this.connectDevice();
		try {
			await this.connecting;
		} catch (e) {
			this.command = null;
			this.disconnected();
			throw e;
		} finally {
			this.connecting = null;
			if (!this.joined) this.scheduleReconnect();
		}
	}
	async connectDevice() {
		if (!navigator.bluetooth)
			throw Error("このブラウザはWeb Bluetoothに対応していません。Windows・Mac・Androidの対応ブラウザ（Chromeなど）で開いてください。");
		if (!this.device) {
			const choose = this.chooseDevice;
			this.chooseDevice = false;
			const granted = navigator.bluetooth.getDevices
				? await navigator.bluetooth.getDevices()
				: [];
			const previous = localStorage.getItem("vvvf-device");
			const known = granted.filter(
				(d) => d.name === "VVVF nano" || d.name?.startsWith("VVVF nano ") || d.id === previous,
			);
			this.device =
				known.length === 1 && !choose
					? known[0]
					: await navigator.bluetooth.requestDevice({
							filters: [{ name: "VVVF nano" }, { namePrefix: "VVVF nano " }],
							optionalServices: [BLE_UUID.service],
						});
			localStorage.setItem("vvvf-device", this.device.id);
			this.device.addEventListener("gattserverdisconnected", this.onDrop);
		}
		if (this.device.gatt.connected && this.command) return;
		const device = this.device, generation = this.generation;
		const check = () => {
			if (this.closed || this.device !== device || this.generation !== generation || !device.gatt.connected)
				throw Error("Bluetooth接続が切断されました。再接続を試みています。");
		};
		// Do not use service objects from an attempt that disconnected mid-discovery.
		const server = await bounded(device.gatt.connect(), this.lifetime.signal, 12000);
		check();
		this.physicalLink = true;
		// Only repeat discovery/selection and joining this same logical session.
		// Keep backoff outside the shared GATT lock so other tabs can send heartbeats.
		const retry = async (fn) => {
			for (let attempt = 0; ; ++attempt) {
				check();
				try {
					const value = await fn(attempt);
					check();
					return value;
				} catch (error) {
					check();
					if (attempt === 2) throw error;
					await wait(100 << attempt);
				}
			}
		};
		const discover = (fn) => retry(() => this.runGatt(() => {check(); return fn();}));
		const service = await discover(() => server.getPrimaryService(BLE_UUID.service));
		const characteristic = (uuid) => discover(() => service.getCharacteristic(uuid));
		const command = await characteristic(BLE_UUID.command);
		const meta = await characteristic(BLE_UUID.patterns);
		let boot, checked;
		const patterns = await readBlePatterns(meta, command, discover, info => {
			check();
			boot = info;
			this.onBoot?.(info);
		}, enabled => { checked = enabled; });
		check();
		this.patterns = patterns;
		this.checked = checked;
		this.reader = new FragmentReader(checked);
		const stream = await characteristic(BLE_UUID.stream);
		if (this.stream) this.stream.removeEventListener("characteristicvaluechanged", this.listener);
		this.stream = stream;
		stream.addEventListener("characteristicvaluechanged", this.listener);
		this.rx = { since: performance.now(), bytes: 0, waves: 0 };
		await discover(() => stream.startNotifications());
		check();
		this.command = command;
		const response = await retry((attempt) => this.fetch("/api/command", {
			// Retry with the original shorter request if the adapter cannot send the extension.
			body: JSON.stringify({action: "join", value: this.everJoined, diag: attempt ? undefined : true}),
		}));
		const result = await response.json();
		check();
		if (!response.ok) {
			this.closed = true;
			throw Error(result.error === "full" ? "同時接続は3画面までです。" : "Dashboardとファームウェアを両方更新してください。");
		}
		this.everJoined = true;
		this.joined = true;
		this.reconnectAttempts = 0;
		this.joinedAt = performance.now();
		this.updateMembership(result.membership);
		if (!this.client) throw Error("接続情報を取得できませんでした。Dashboardとファームウェアを両方更新してください。");
		this.onJoin?.(this.client, {...boot, ...result});
	}
	updateMembership(info) {
		if (info?.version !== 2 || typeof info.web !== "boolean" || !Array.isArray(info.clients)) return;
		const client = info.clients.find((c) => c.session === this.session) || null;
		if (client && ["control", "wave", "first"].some((key) => typeof client[key] !== "boolean")) return;
		if (!!client?.wave !== !!this.client?.wave) {
			this.reader.frames.delete(1);
			this.reader.frames.delete(4);
		}
		this.client = client;
		this.web = info.web;
		const shield = info.shield;
		this.shield = typeof shield?.enabled === "boolean" &&
			Number.isFinite(shield.min_percent) && Number.isFinite(shield.max_hz) ? shield : null;
		this.consist = info.consist || null;
		this.onMembership?.(client);
	}
	// Web Locks serialize selector/read pairs across tabs sharing a GATT link.
	// Each page releases the lock, so other tabs can still send heartbeats.
	runGatt(fn) {
		const {signal} = this.lifetime;
		const run = () => {
			signal.throwIfAborted();
			const execute = () => bounded(fn(), signal, 4000);
			if (!globalThis.navigator?.locks?.request) return execute();
			return navigator.locks.request(`vvvf-gatt-${this.device?.id}`,
				{signal: AbortSignal.any([signal, AbortSignal.timeout(5000)])}, execute);
		};
		const result = this.gattQueue.catch(() => {}).then(run);
		this.gattQueue = result;
		return result;
	}
	receive(view) {
		try {
			const frame = this.reader.push(view);
			if (!frame) return;
			if (frame.kind === 0) {
				this.state = decodeBleState(frame.bytes, this.patterns);
				this.stateAt = performance.now();
				this.onState?.(this.state);
			} else if (frame.kind === 1 || frame.kind === 4) {
				if (this.client?.wave) this.onWave?.(
					frame.kind === 4 ? unpackWave(frame.bytes).buffer : frame.bytes.buffer);
				++this.rx.waves;
			}
			else if (frame.kind === 3) {
				const info = JSON.parse(decoder.decode(frame.bytes));
				if (this.joined) this.updateMembership(info);
			} else {
				const reply = JSON.parse(decoder.decode(frame.bytes)),
					pending = this.pending.get(reply.request);
				if (pending && reply.session === this.session && Number.isInteger(reply.status) &&
					reply.status >= 200 && reply.status <= 599 && ![204, 205, 304].includes(reply.status)) {
					if (Number.isFinite(reply.uptime_ms) && Number.isFinite(pending.sentAt)) {
						const receivedAt = performance.timeOrigin + performance.now();
						const rtt = receivedAt - pending.sentAt;
						const offset = reply.uptime_ms - (receivedAt + pending.sentAt) / 2;
						if (!this.clockEstimate || rtt < this.clockEstimate.rtt)
							this.clockEstimate = {rtt, offset};
						else if (!this.calibrating && rtt <= this.clockEstimate.rtt + 3)
							this.clockEstimate.offset += (offset - this.clockEstimate.offset) * 0.05;
					}
					clearTimeout(pending.timer);
					this.pending.delete(reply.request);
					pending.resolve(
						new Response(JSON.stringify(reply), {
							status: reply.status,
						}),
					);
				}
			}
			this.rx.bytes += frame.bytes.length;
			const now = performance.now(), elapsed = now - this.rx.since;
			if (elapsed >= 5000) {
				console.info("BLE RX", {
					kBps: +(this.rx.bytes / elapsed).toFixed(1),
					waveFps: +(this.rx.waves * 1000 / elapsed).toFixed(1),
				});
				this.rx = { since: now, bytes: 0, waves: 0 };
			}
		} catch {
			/* discard malformed/incomplete telemetry, keeping the control lease independent */
		}
	}
	disconnected(physical = false) {
		// Only count a real GATT loss once. A rejected write and the subsequent
		// browser disconnect event can both arrive for the same physical link.
		if (!this.closed && this.physicalLink && (physical || !this.device?.gatt.connected)) {
			this.physicalLink = false;
			const now = performance.now();
			this.drops = this.drops.filter((at) => now - at < DROP_WINDOW_MS);
			this.drops.push(now);
			if (this.drops.length >= MAX_DROPS) this.reconnectPaused = true;
			this.lastDrop = now;
		}
		if (!this.closed && this.joined) {
			try { this.onDisconnect?.(this.state); } catch {} // Never delay teardown for the log.
		}
		++this.generation;
		this.lifetime.abort();
		this.lifetime = new AbortController();
		this.gattQueue = Promise.resolve();
		if (this.stream)
			this.stream.removeEventListener(
				"characteristicvaluechanged",
				this.listener,
			);
		this.stream = null;
		this.command = null;
		this.state = null;
		this.clockEstimate = null;
		this.client = null;
		this.web = false;
		this.shield = null;
		this.consist = null;
		this.joined = false;
		this.onMembership?.(null);
		this.reader = new FragmentReader();
		for (const p of this.pending.values()) {
			clearTimeout(p.timer);
			p.reject(Error("Bluetoothの接続が途絶しました。"));
		}
		this.pending.clear();
		this.scheduleReconnect();
	}
	scheduleReconnect() {
		if (!this.device || this.closed || this.connecting || this.reconnectTimer) return;
		if (this.reconnectPaused || this.reconnectAttempts >= MAX_RECONNECTS) {
			this.reconnectPaused = true;
			return;
		}
		const delay = Math.min(500 << this.reconnectAttempts++, 8000);
		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = null;
			void this.connect().catch(() => {});
		}, performance.now() - this.lastDrop < 3000 ? 3000 : delay);
	}

	async heartbeat() {
		const generation = this.generation, started = performance.now(), replies = [];
		// Repeat the beat to keep the lease alive, but accept a late reply to any
		// earlier one: on a noisy link the ACK is usually delayed, not lost.
		while (performance.now() - started < LINK_LOST_MS) {
			if (!this.joined || generation !== this.generation) return;
			replies.push(this.fetch("/api/command", {body: '{"action":"heartbeat"}'}));
			const reply = await Promise.race([
				Promise.any(replies).catch(() => wait(HEARTBEAT_RETRY_MS)),
				wait(HEARTBEAT_RETRY_MS),
			]);
			if (reply?.ok) return;
			if (reply) break; // A rejected session needs a new join.
		}
		if (generation === this.generation) this.disconnected();
	}

	async fetch(path, options = {}) {
		if (!this.device?.gatt.connected || !this.command)
			throw Error("Bluetooth接続待ち");
		if (path === "/api/command") {
			const characteristic = this.command;
			const payload = JSON.parse(options.body);
			const request = ++this.request,
				body = encoder.encode(
					JSON.stringify({ ...payload, session: this.session, request }),
				);
			return new Promise((resolve, reject) => {
				const timer = setTimeout(() => {
					this.pending.delete(request);
					reject(Error("Bluetooth応答待ちがタイムアウトしました。"));
				}, payload.action === "heartbeat" ? LINK_LOST_MS : 1400);
				this.pending.set(request, { resolve, reject, timer });
				// Application acknowledgement includes the request ID and policy result.
				// Avoid Windows ATT response stalls during simultaneous notifications.
				this.runGatt(() => {
					if (this.command !== characteristic || !this.pending.has(request))
						throw Error("Bluetoothの接続が途絶しました。");
					this.pending.get(request).sentAt = performance.timeOrigin + performance.now();
					return characteristic.writeValueWithoutResponse(this.checked ? checkedWrite(body) : body);
				}).catch((e) => {
					clearTimeout(timer);
					this.pending.delete(request);
					reject(e);
				});
			});
		}
		if (path === "/api/patterns")
			return new Response(JSON.stringify(this.patterns));
		if (path === "/api/state") {
			// Some adapters stop notifying without emitting gattserverdisconnected.
			if (this.joined && performance.now() - Math.max(this.joinedAt, this.stateAt) > STATE_LOST_MS)
				this.disconnected();
			if (!this.joined || !this.state || performance.now() - this.stateAt > LINK_LOST_MS)
				throw Error("状態更新待ち");
			return new Response(JSON.stringify({...this.state, web: this.web}));
		}
		throw Error("通信経路が不正です");
	}
	async syncClock() {
		this.clockEstimate = null;
		this.calibrating = true;
		try {
			for (let i = 0; i < 3; ++i) {
				const response = await this.fetch("/api/command", {body: JSON.stringify({action: "clock"})});
				if (!response.ok) throw Error("併結の時刻を確認できませんでした。");
			}
		} finally { this.calibrating = false; }
		if (!this.clockEstimate) throw Error("Dashboardと両方のファームウェアを更新してください。");
		return this.clockEstimate;
	}
	async sendMotion(frame, current = () => true) {
		const command = this.command, generation = this.generation;
		if (!command || !this.device?.gatt.connected) throw Error("Bluetooth接続待ち");
		return this.runGatt(() => {
			if (!current()) return;
			if (this.command !== command || this.generation !== generation) throw Error("Bluetoothの接続が途絶しました。");
			// Re-sample the PC curve when the GATT lock is actually acquired.
			// Never write a snapshot that aged while another operation held it.
			const now = performance.timeOrigin + performance.now();
			const elapsed = now - frame.host_at;
			const live = Number.isFinite(frame.host_at) ? {...frame,
				at_ms: (frame.at_ms + Math.round(elapsed)) >>> 0,
				speed: advanceMotion({...frame, at: frame.host_at}, now)} : frame;
			const bytes = encodeConsistMotion(live);
			return command.writeValueWithoutResponse(this.checked ? checkedWrite(bytes) : bytes);
		});
	}
	close() {
		this.closed = true;
		clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
		// A page is a logical client. Closing it must not disconnect another tab
		// using the same underlying OS connection. Timeout covers a lost leave.
		if (this.command && this.device?.gatt.connected) {
			const bytes = encoder.encode(JSON.stringify({action: "leave", session: this.session}));
			void this.command.writeValueWithoutResponse(this.checked ? checkedWrite(bytes) : bytes).catch(() => {});
		}
		this.device?.removeEventListener?.("gattserverdisconnected", this.onDrop);
		this.device = null;
		this.disconnected();
	}
}
