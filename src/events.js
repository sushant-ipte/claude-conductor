import { EventEmitter } from 'node:events';

// Central bus. Everything that wants live UI updates emits here; the web
// server forwards these to browsers over Server-Sent Events.
export const bus = new EventEmitter();
bus.setMaxListeners(100);

export function emit(type, payload = {}) {
  bus.emit('event', { type, ts: new Date().toISOString(), ...payload });
}
