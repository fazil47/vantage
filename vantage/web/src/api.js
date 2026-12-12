const TOKEN_KEY = "session-token";

// The token the server's pages need: the one in the address, remembered in
// `storage` for later visits, or else the one remembered. A proxy in front of
// the server (an Amp portal) may sign in through a redirect that drops it, so
// once a browser has opened the link with the token, the bare address works.
export function sessionToken(search, storage) {
  const given = new URLSearchParams(search).get("token");
  try {
    if (given) storage?.setItem(TOKEN_KEY, given);
    return given || storage?.getItem(TOKEN_KEY) || "";
  } catch {
    // Storage can be off, as in a private window.
    return given || "";
  }
}

export const token = sessionToken(window.location.search, window.localStorage);

// The subject of notes about the workspace as a whole, as the server names it.
export const WORKSPACE = "*";

// The server's events at `path`, each to `onMessage`; returns what stops
// listening. Closed while the page is hidden away (the browser's back-forward
// cache keeps a left page, and its streams, which hold some of the six
// connections a browser opens to a server; held, they stall the next
// page's requests), and opened again when it is shown.
export function listen(path, onMessage) {
  let events = null;
  const open = () => {
    events?.close();
    events = new EventSource(apiUrl(path));
    events.onmessage = onMessage;
  };
  const hidden = () => {
    events?.close();
    events = null;
  };
  const shown = (event) => {
    if (event.persisted) open();
  };
  open();
  window.addEventListener("pagehide", hidden);
  window.addEventListener("pageshow", shown);
  return () => {
    hidden();
    window.removeEventListener("pagehide", hidden);
    window.removeEventListener("pageshow", shown);
  };
}

export function apiUrl(path, values = {}) {
  const url = new URL(path, window.location.origin);
  url.searchParams.set("token", token);
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, value);
    }
  }
  return url.toString();
}

export async function api(path, options = {}, values = {}) {
  const response = await fetch(apiUrl(path, values), {
    ...options,
    headers: {
      "content-type": "application/json",
      ...(options.headers || {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `${response.status} ${response.statusText}`);
    error.status = response.status;
    throw error;
  }
  return body;
}

function href(path, values = {}) {
  const url = new URL(path, window.location.origin);
  url.searchParams.set("token", token);
  for (const [key, value] of Object.entries(values)) {
    if (value || value === 0) url.searchParams.set(key, value);
  }
  return `${url.pathname}${url.search}`;
}

export const routes = {
  graph: (values = {}) => href("/", values),
  files: (values = {}) => href("/files", values),
  // A module's code (or `file`, one of its files), in the Files view's
  // editor; `line` from 0.
  code: (module, values = {}) => href("/files", { module, ...values }),
  note: (module, file) =>
    href(`/notes/${encodeURIComponent(module)}/${encodeURIComponent(file)}`),
  drawing: (module, file, values = {}) =>
    href(`/drawings/${encodeURIComponent(module)}/${encodeURIComponent(file)}`, values),
};
