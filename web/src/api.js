import { useCallback, useEffect, useRef, useState } from 'react';

export async function api(path, method = 'GET', body) {
  const r = await fetch('/api' + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || 'request failed');
  return j.data;
}

// Subscribe to the server's SSE bus.
export function useStream(onEvent) {
  const ref = useRef(onEvent);
  ref.current = onEvent;
  useEffect(() => {
    const es = new EventSource('/api/stream');
    es.onmessage = (e) => {
      let ev;
      try { ev = JSON.parse(e.data); } catch { return; }
      ref.current(ev);
    };
    return () => es.close();
  }, []);
}

// A counter that bumps whenever an SSE event of one of `types` arrives.
export function useReload(types) {
  const [n, setN] = useState(0);
  const key = types.join(',');
  useStream((ev) => { if (key.split(',').includes(ev.type)) setN((x) => x + 1); });
  return n;
}

// Fetch `path`, re-fetching whenever `dep` changes.
export function useApi(path, dep) {
  const [state, setState] = useState({ data: null, error: null });
  const load = useCallback(async () => {
    try { setState({ data: await api(path), error: null }); } catch (e) { setState({ data: null, error: e.message }); }
  }, [path]);
  useEffect(() => { load(); }, [load, dep]);
  return { ...state, reload: load };
}

export const fmtTime = (t) => (t ? new Date(t.includes('T') ? t : t.replace(' ', 'T') + 'Z').toLocaleString() : '');
export const errAlert = (e) => window.alert(e.message || String(e));
