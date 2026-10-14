(() => {
  const script = document.currentScript as HTMLScriptElement | null,
    key = script?.dataset.site;
  if (
    !script?.src ||
    !key ||
    !/^[a-f0-9]{48}$/.test(key) ||
    document.querySelector(`[data-osc-site="${key}"]`)
  )
    return;
  const server = new URL(script.src).origin,
    storage = `osc:${server}:${key}`,
    frame = document.createElement("iframe");
  frame.dataset.oscSite = key;
  frame.title = "OpenSiteChat support";
  frame.src = `${server}/widget/index.html?site=${key}&origin=${encodeURIComponent(location.origin)}`;
  frame.referrerPolicy = "no-referrer";
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
  Object.assign(frame.style, {
    position: "fixed",
    right: "18px",
    bottom: "18px",
    width: "76px",
    height: "76px",
    border: "0",
    background: "transparent",
    zIndex: "2147483000",
    colorScheme: "light",
  });
  function read(name: string) {
    try {
      return JSON.parse(localStorage.getItem(`${storage}:${name}`) ?? "null");
    } catch {
      return null;
    }
  }
  function write(name: string, value: unknown) {
    try {
      if (value === null) localStorage.removeItem(`${storage}:${name}`);
      else localStorage.setItem(`${storage}:${name}`, JSON.stringify(value));
    } catch {
      /* In-memory sessions continue when storage is blocked. */
    }
  }
  let token: string | undefined,
    initializing = false,
    generation = 0;
  const calls = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  let channel: BroadcastChannel | undefined;
  try {
    channel = new BroadcastChannel(storage);
  } catch {
    /* storage can be unavailable */
  }
  const send = (data: unknown) =>
    frame.contentWindow?.postMessage(data, server);
  let storageAvailable = true;
  try {
    localStorage.setItem(`${storage}:probe`, "1");
    localStorage.removeItem(`${storage}:probe`);
  } catch {
    storageAvailable = false;
  }
  async function init(fresh = false) {
    if (initializing) return;
    initializing = true;
    const epoch = generation;
    try {
      const saved = read("session");
      token =
        !fresh && typeof saved?.token === "string" ? saved.token : undefined;
      if (!token) {
        const response = await fetch(`${server}/api/v1/widget/sessions`, {
          method: "POST",
          credentials: "omit",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            site_key: key,
            locale: navigator.language.startsWith("ru") ? "ru" : "en",
          }),
        });
        if (!response.ok) throw new Error("Unavailable");
        const data = await response.json();
        if (epoch !== generation) return;
        // A peer may have committed an identity rotation while this anonymous
        // renewal was in flight. Keep that newer shared session authoritative.
        const current = read("session");
        if (
          /^[A-Za-z0-9_-]{43}$/.test(current?.token) &&
          current.token !== saved?.token
        ) {
          adopt(current);
          return;
        }
        token = data.token;
        write("session", data);
      }
      send({
        type: "osc:init",
        token,
        pending: read("pending"),
        draft: read("draft"),
        storage_available: storageAvailable,
      });
    } catch {
      if (epoch === generation) send({ type: "osc:unavailable" });
    } finally {
      if (epoch === generation) initializing = false;
    }
  }
  function invalidate() {
    generation++;
    initializing = false;
    token = undefined;
    write("session", null);
    write("pending", null);
    write("draft", null);
    send({ type: "osc:invalidate" });
    void init(true);
  }
  function adopt(session: any) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(session?.token)) return;
    // Broadcasts can arrive out of order; the committed shared record wins.
    const current = read("session");
    if (/^[A-Za-z0-9_-]{43}$/.test(current?.token)) session = current;
    if (session.token === token) return;
    generation++;
    initializing = false;
    token = session.token;
    write("pending", null);
    write("draft", null);
    send({ type: "osc:invalidate" });
    send({ type: "osc:init", token, storage_available: storageAvailable });
  }
  const notify = (session: unknown) => {
    channel?.postMessage({ type: "invalidate", session });
    write("invalidate", crypto.randomUUID());
  };
  if (channel)
    channel.onmessage = (e) => {
      if (e.data?.type === "invalidate") adopt(e.data.session);
    };
  addEventListener("storage", (e) => {
    if (!channel && e.key === `${storage}:invalidate`) adopt(read("session"));
  });
  const call = (method: string, data: unknown = {}) =>
    new Promise((resolve, reject) => {
      if (!token) {
        reject(new Error("NOT_READY"));
        return;
      }
      const id = crypto.randomUUID(),
        timer = setTimeout(() => {
          calls.delete(id);
          reject(new Error("TIMEOUT"));
        }, 15000);
      calls.set(id, { resolve, reject, timer });
      send({ type: "osc:command", id, method, data });
    });
  (window as any).OpenSiteChat = Object.freeze({
    identify: (assertion: unknown) => call("identify", assertion),
    reset: () => call("reset"),
    setContact: (contact: unknown) => call("contact", contact),
    requestEmailLink: (email: string, purpose = "continuation") =>
      call("email", { email, purpose }),
  });
  addEventListener("message", (event) => {
    if (
      event.origin !== server ||
      event.source !== frame.contentWindow ||
      !event.data ||
      typeof event.data !== "object"
    )
      return;
    const p = event.data;
    if (
      p.type === "osc:engagement-context" &&
      p.consent === true &&
      p.session_token === token
    )
      send({
        type: "osc:engagement-path",
        pathname: location.pathname.slice(0, 2048),
        session_token: token,
      });
    if (p.type === "osc:request-reset") {
      const epoch = generation;
      void call("reset").catch(() => {
        if (epoch === generation) send({ type: "osc:unavailable" });
      });
    }
    if (p.type === "osc:result" && typeof p.id === "string") {
      const waiting = calls.get(p.id);
      if (!waiting) return;
      clearTimeout(waiting.timer);
      calls.delete(p.id);
      if (p.error) {
        waiting.reject(new Error(p.error));
        return;
      }
      if (p.method === "identify" || p.method === "reset") {
        token = p.result.token;
        write("session", p.result);
        write("pending", null);
        write("draft", null);
        notify(p.result);
      }
      waiting.resolve(p.result);
    }
    if (p.type === "osc:ready") void init();
    if (p.type === "osc:open") {
      Object.assign(frame.style, {
        width: p.open ? `${Math.min(390, innerWidth - 24)}px` : "76px",
        height: p.open ? `${Math.min(590, innerHeight - 30)}px` : "76px",
        right: "12px",
        bottom: "12px",
      });
    }
    if (p.type === "osc:invitation")
      Object.assign(frame.style, {
        width: p.visible ? `${Math.min(320, innerWidth - 24)}px` : "76px",
        height: p.visible ? `${Math.min(320, innerHeight - 30)}px` : "76px",
      });
    if (
      p.type === "osc:pending" &&
      p.session_token === token &&
      p.command &&
      typeof p.command.body === "string" &&
      [...p.command.body].length <= 8000 &&
      typeof p.command.client_message_id === "string"
    ) {
      write("pending", p.command);
    }
    if (
      p.type === "osc:accepted" &&
      p.session_token === token &&
      read("pending")?.client_message_id === p.client_message_id
    ) {
      write("pending", null);
      write("draft", null);
    }
    if (
      p.type === "osc:draft" &&
      p.session_token === token &&
      p.draft &&
      typeof p.draft.body === "string" &&
      [...p.draft.body].length <= 8000
    )
      write("draft", p.draft);
    if (p.type === "osc:renew") {
      if (typeof p.token === "string" && p.token !== token) return;
      const current = read("session");
      if (
        /^[A-Za-z0-9_-]{43}$/.test(current?.token) &&
        current.token !== token
      ) {
        adopt(current);
        return;
      }
      invalidate();
    }
  });
  document.body.append(frame);
})();
