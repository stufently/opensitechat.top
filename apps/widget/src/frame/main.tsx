/** @jsxImportSource preact */
import { render } from "preact";
import { useState, useEffect, useRef, useCallback } from "preact/hooks";
import "./style.css";
const params = new URLSearchParams(location.search),
  continuation = params.get("continuation") === "1",
  parentOrigin = continuation ? location.origin : (params.get("origin") ?? "");
let siteKey = params.get("site") ?? "";
const texts = {
  en: {
    title: "How can we help?",
    greeting: "Leave us a message. We’ll be happy to help.",
    placeholder: "Write a message…",
    send: "Send",
    retry: "Try again",
    support: "Chat with us",
    close: "Close chat",
    unavailable: "Chat is currently unavailable.",
    connecting: "Connecting…",
    online: "We’re here to help",
    pending: "Sending…",
    failed: "Not sent — retry",
    reset: "Start a new session",
    powered: "Powered by OpenSiteChat",
    ephemeral:
      "This browser cannot save your chat session. Keep this tab open.",
    separate: "Your previous conversation remains separate from this account.",
    continueEmail: "Continue by email",
    contactName: "Name (optional)",
    email: "Email",
    emailLink: "Email me a link",
    emailSent: "Check your inbox for a one-time link.",
    emailFailed: "We could not send a link. Please try again later.",
  },
  ru: {
    title: "Чем можем помочь?",
    greeting: "Напишите нам — будем рады помочь.",
    placeholder: "Напишите сообщение…",
    send: "Отправить",
    retry: "Повторить",
    support: "Написать нам",
    close: "Закрыть чат",
    unavailable: "Чат сейчас недоступен.",
    connecting: "Соединение…",
    online: "Мы готовы помочь",
    pending: "Отправляем…",
    failed: "Не отправлено — повторить",
    reset: "Начать новую сессию",
    powered: "Работает на OpenSiteChat",
    ephemeral:
      "Браузер не сохраняет сессию чата. Оставьте эту вкладку открытой.",
    separate: "Предыдущая переписка осталась отдельно от этой учётной записи.",
    continueEmail: "Продолжить по email",
    contactName: "Имя (необязательно)",
    email: "Email",
    emailLink: "Отправить ссылку",
    emailSent: "Проверьте почту: вам отправлена одноразовая ссылка.",
    emailFailed: "Не удалось отправить ссылку. Попробуйте позже.",
  },
};
type Command = {
  client_message_id: string;
  body: string;
  create_key: string;
  conversation_id?: string;
};
function validPending(value: any): value is Command {
  return (
    value &&
    typeof value.body === "string" &&
    [...value.body].length <= 8000 &&
    /^[0-9a-f-]{36}$/i.test(value.client_message_id) &&
    /^[0-9a-f-]{36}$/i.test(value.create_key) &&
    (!value.conversation_id || /^[0-9a-f-]{36}$/i.test(value.conversation_id))
  );
}
function validParentOrigin() {
  try {
    const origin = new URL(parentOrigin);
    return (
      ["https:", "http:"].includes(origin.protocol) &&
      origin.origin === parentOrigin &&
      (continuation || /^[a-f0-9]{48}$/.test(siteKey))
    );
  } catch {
    return false;
  }
}
const parentMessage = (data: unknown) => {
  if (validParentOrigin()) parent.postMessage(data, parentOrigin);
};
function Widget() {
  const [opened, setOpened] = useState(continuation),
    [token, setToken] = useState<string>(),
    [validated, setValidated] = useState(false),
    [site, setSite] = useState<any>(),
    [language, setLanguage] = useState<"en" | "ru">(
      navigator.language.startsWith("ru") ? "ru" : "en",
    ),
    [body, setBody] = useState(""),
    [messages, setMessages] = useState<any[]>([]),
    [pending, setPending] = useState<Command>(),
    [sending, setSending] = useState(false),
    [failed, setFailed] = useState(false),
    [unavailable, setUnavailable] = useState(false),
    [connected, setConnected] = useState(false);
  const [ephemeral, setEphemeral] = useState(continuation),
    [separate, setSeparate] = useState(false);
  const [emailAvailable, setEmailAvailable] = useState(false),
    [contactOpen, setContactOpen] = useState(false),
    [contactName, setContactName] = useState(""),
    [contactEmail, setContactEmail] = useState(""),
    [contactBusy, setContactBusy] = useState(false),
    [contactResult, setContactResult] = useState<"success" | "error">();
  const conversation = useRef<any>(undefined),
    cursor = useRef("0"),
    activeToken = useRef<string | undefined>(undefined),
    busy = useRef(false),
    catchUpAgain = useRef(false),
    deliveryBusy = useRef(false),
    ws = useRef<WebSocket | undefined>(undefined),
    bottom = useRef<HTMLDivElement>(null);
  const t = texts[language];
  const clearIdentity = useCallback(() => {
    activeToken.current = undefined;
    setToken(undefined);
    setValidated(false);
    setConnected(false);
    catchUpAgain.current = false;
    conversation.current = undefined;
    cursor.current = "0";
    setMessages([]);
    setPending(undefined);
    setBody("");
    setFailed(false);
    setContactName("");
    setContactEmail("");
    setContactOpen(false);
    setContactResult(undefined);
    ws.current?.close();
  }, []);
  const request = useCallback(
    async (path: string, options: RequestInit = {}) => {
      const requestToken = activeToken.current;
      const response = await fetch(`/api/v1/widget${path}`, {
        ...options,
        credentials: "omit",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${requestToken}`,
          ...options.headers,
        },
      });
      const data = await response.json();
      if (activeToken.current !== requestToken)
        throw new Error("SESSION_CHANGED");
      if (!response.ok) {
        if (response.status === 401) {
          activeToken.current = undefined;
          setValidated(false);
          setToken(undefined);
          conversation.current = undefined;
          cursor.current = "0";
          setMessages([]);
          setPending(undefined);
          setBody("");
          ws.current?.close();
          parentMessage({ type: "osc:renew" });
        }
        throw new Error(data?.error?.code ?? "UNAVAILABLE");
      }
      return data;
    },
    [],
  );
  const catchUp = useCallback(
    async function catchUp() {
      if (!conversation.current || !activeToken.current) return;
      if (busy.current) {
        catchUpAgain.current = true;
        return;
      }
      const sessionToken = activeToken.current;
      busy.current = true;
      catchUpAgain.current = false;
      try {
        let more = true,
          rounds = 0;
        while (more && rounds++ < 10) {
          const history = await request(
            `/conversations/${conversation.current.id}/events?cursor=${cursor.current}`,
          );
          cursor.current = history.next_cursor;
          more = history.has_more;
          setMessages((old) => {
            const byId = new Map(old.map((m) => [m.id, m]));
            for (const e of history.items)
              if (e.type === "message.created" && e.payload.message)
                byId.set(e.payload.message.id, e.payload.message);
            return [...byId.values()].slice(-200);
          });
        }
        if (more) catchUpAgain.current = true;
      } catch {
        if (activeToken.current === sessionToken) setConnected(false);
      } finally {
        busy.current = false;
        if (catchUpAgain.current) {
          catchUpAgain.current = false;
          void catchUp();
        }
      }
    },
    [request],
  );
  const deliver = useCallback(
    async (command: Command) => {
      if (deliveryBusy.current || !activeToken.current) return;
      deliveryBusy.current = true;
      setSending(true);
      setFailed(false);
      try {
        const data = command.conversation_id
          ? await request(
              `/conversations/${command.conversation_id}/messages`,
              {
                method: "POST",
                body: JSON.stringify({
                  client_message_id: command.client_message_id,
                  body: command.body,
                  attachment_ids: [],
                }),
              },
            )
          : await request("/conversations", {
              method: "POST",
              headers: { "Idempotency-Key": command.create_key },
              body: JSON.stringify({
                first_message: {
                  client_message_id: command.client_message_id,
                  body: command.body,
                  attachment_ids: [],
                },
              }),
            });
        if (
          !conversation.current ||
          conversation.current.id !== data.conversation.id
        ) {
          conversation.current = data.conversation;
          cursor.current = "0";
          setMessages([]);
          if (ws.current?.readyState === 1)
            ws.current.send(
              JSON.stringify({
                type: "subscribe",
                conversation_id: data.conversation.id,
              }),
            );
        }
        setPending(undefined);
        setBody("");
        parentMessage({
          type: "osc:accepted",
          client_message_id: command.client_message_id,
        });
        await catchUp();
      } catch {
        setFailed(true);
      } finally {
        setSending(false);
        deliveryBusy.current = false;
      }
    },
    [request, catchUp],
  );
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== parent || event.origin !== parentOrigin) return;
      const p = event.data;
      if (p?.type === "osc:invalidate") clearIdentity();
      if (
        !continuation &&
        p?.type === "osc:command" &&
        /^[0-9a-f-]{36}$/i.test(p.id) &&
        validParentOrigin()
      ) {
        const routes: Record<string, { path: string; method: string }> = {
          identify: { path: "/identify", method: "POST" },
          reset: { path: "/reset", method: "POST" },
          contact: { path: "/contact", method: "PATCH" },
          email: { path: "/email/request", method: "POST" },
        };
        const route = routes[p.method];
        if (route)
          void request(route.path, {
            method: route.method,
            body: JSON.stringify(p.data),
          })
            .then((result) => {
              if (p.method === "identify" || p.method === "reset") {
                clearIdentity();
                setSeparate(result.history_policy === "separate");
                activeToken.current = result.token;
                setToken(result.token);
                setUnavailable(false);
              }
              parentMessage({
                type: "osc:result",
                id: p.id,
                method: p.method,
                result,
              });
            })
            .catch((error) =>
              parentMessage({
                type: "osc:result",
                id: p.id,
                error: error.message,
              }),
            );
      }
      if (
        continuation &&
        p?.type === "osc:continuation:session" &&
        /^[a-f0-9]{48}$/.test(p.session?.public_key) &&
        /^[A-Za-z0-9_-]{43}$/.test(p.session?.token)
      ) {
        siteKey = p.session.public_key;
        setValidated(false);
        activeToken.current = p.session.token;
        setToken(p.session.token);
        setUnavailable(false);
      }
      if (
        p?.type === "osc:init" &&
        typeof p.token === "string" &&
        /^[A-Za-z0-9_-]{43}$/.test(p.token)
      ) {
        if (!validParentOrigin()) return;
        if (activeToken.current !== p.token) clearIdentity();
        setValidated(false);
        activeToken.current = p.token;
        setToken(p.token);
        setEphemeral(p.storage_available === false);
        setUnavailable(false);
        if (validPending(p.pending)) setPending(p.pending);
      }
      if (p?.type === "osc:unavailable") setUnavailable(true);
    };
    addEventListener("message", onMessage);
    parentMessage({
      type: continuation ? "osc:continuation:ready" : "osc:ready",
    });
    return () => removeEventListener("message", onMessage);
  }, [clearIdentity, request]);
  useEffect(() => {
    if (!token) return;
    let alive = true,
      reconnect: ReturnType<typeof setTimeout> | undefined,
      config: any,
      initialized = false;
    setConnected(false);
    async function connect() {
      try {
        config ??= await request("/config");
        if (!alive) return;
        if (
          config.site.public_key !== siteKey ||
          (!continuation && !config.allowed_origins.includes(parentOrigin))
        ) {
          setUnavailable(true);
          return;
        }
        setValidated(true);
        setSite(config.site);
        setEmailAvailable(config.capabilities?.email_continuation === true);
        setLanguage(config.site.default_locale === "ru" ? "ru" : "en");
        if (!initialized) {
          const active = await request("/conversations/active");
          if (active.conversation) {
            conversation.current = active.conversation;
            cursor.current =
              BigInt(active.conversation.last_public_seq) > 200n
                ? String(BigInt(active.conversation.last_public_seq) - 200n)
                : "0";
            await catchUp();
          }
          initialized = true;
        }
        if (!alive || activeToken.current !== token) return;
        const socket = new WebSocket(config.websocket_url);
        ws.current = socket;
        socket.onopen = () =>
          socket.send(
            JSON.stringify({
              type: "authenticate",
              token,
              conversation_id: conversation.current?.id,
            }),
          );
        socket.onmessage = (e) => {
          if (!alive || activeToken.current !== token) return;
          const p = JSON.parse(e.data);
          if (p.type === "ready") setConnected(true);
          if (p.type === "cursor") void catchUp();
        };
        socket.onclose = () => {
          if (!alive) return;
          setConnected(false);
          if (alive) reconnect = setTimeout(() => void connect(), 2500);
        };
      } catch {
        if (!alive || activeToken.current !== token) return;
        setConnected(false);
        if (alive) reconnect = setTimeout(() => void connect(), 2500);
      }
    }
    void connect();
    return () => {
      alive = false;
      clearTimeout(reconnect);
      ws.current?.close();
    };
  }, [token, request, catchUp]);
  useEffect(() => {
    if (!token || !opened) return;
    if (connected) {
      void catchUp();
      return;
    }
    let alive = true,
      timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await catchUp();
      if (alive) timer = setTimeout(poll, document.hidden ? 30000 : 5000);
    }
    timer = setTimeout(poll, document.hidden ? 30000 : 5000);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [token, opened, connected, catchUp]);
  useEffect(() => {
    if (pending && token && validated && !failed) void deliver(pending);
  }, [pending, token, validated, failed, deliver]);
  useEffect(() => {
    const onOnline = () => {
      if (pending && validated) void deliver(pending);
    };
    addEventListener("online", onOnline);
    return () => removeEventListener("online", onOnline);
  }, [pending, validated, deliver]);
  useEffect(() => {
    if (opened && (messages.length > 0 || pending || contactOpen))
      bottom.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages.length, pending, opened, contactOpen]);
  function toggle(open: boolean) {
    setOpened(open);
    parentMessage({ type: "osc:open", open });
  }
  if (!opened)
    return (
      <button
        type="button"
        className="launcher"
        aria-label={t.support}
        onClick={() => toggle(true)}
      >
        <svg
          width="27"
          height="27"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.7"
          aria-hidden="true"
        >
          <path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l-3 2V11.5A8.5 8.5 0 0 1 9.5 3h3a8.5 8.5 0 0 1 8.5 8.5Z" />
          <path d="M7 11h8m-8 4h5" />
        </svg>
      </button>
    );
  return (
    <section
      className="widget"
      style={{ "--color": site?.settings?.color ?? "#28694f" }}
    >
      <header>
        <div className="support-avatar">◌</div>
        <div>
          <strong>{site?.settings?.title ?? t.title}</strong>
          <small>
            <span className={connected ? "dot" : "dot waiting"} />
            {t[connected ? "online" : "connecting"]}
          </small>
        </div>
        <button
          type="button"
          aria-label={t.close}
          onClick={() => toggle(false)}
        >
          ×
        </button>
      </header>
      <div className="history" aria-live="polite">
        {ephemeral && <p className="greeting">{t.ephemeral}</p>}
        {separate && <p className="greeting">{t.separate}</p>}
        <div className="greeting">{site?.settings?.greeting ?? t.greeting}</div>
        {unavailable && (
          <div className="error" role="alert">
            {t.unavailable}
          </div>
        )}
        {messages.map((m) => (
          <article
            className={`message ${m.sender_kind === "visitor" ? "visitor" : "team"}`}
            key={m.id}
          >
            {m.sender_kind === "ai" && <small>AI</small>}
            <p>{m.body}</p>
            <time>
              {new Date(m.created_at).toLocaleTimeString(language, {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </time>
          </article>
        ))}
        {pending &&
          !messages.some(
            (m) => m.client_message_id === pending.client_message_id,
          ) && (
            <article className="message visitor optimistic">
              <p>{pending.body}</p>
              <small>{failed ? t.failed : t.pending}</small>
            </article>
          )}
        {contactOpen && (
          <form
            className="contact-form"
            onSubmit={async (e) => {
              e.preventDefault();
              if (contactBusy) return;
              setContactBusy(true);
              setContactResult(undefined);
              try {
                await request("/contact", {
                  method: "PATCH",
                  body: JSON.stringify({
                    display_name: contactName || null,
                    email: contactEmail,
                  }),
                });
                await request("/email/request", {
                  method: "POST",
                  body: JSON.stringify({
                    email: contactEmail,
                    purpose: "continuation",
                  }),
                });
                setContactResult("success");
              } catch {
                setContactResult("error");
              } finally {
                setContactBusy(false);
              }
            }}
          >
            <label>
              {t.contactName}
              <input
                value={contactName}
                maxLength={120}
                onInput={(e) => setContactName(e.currentTarget.value)}
                disabled={contactBusy}
              />
            </label>
            <label>
              {t.email}
              <input
                type="email"
                value={contactEmail}
                required
                maxLength={254}
                onInput={(e) => setContactEmail(e.currentTarget.value)}
                disabled={contactBusy}
              />
            </label>
            <button type="submit" disabled={contactBusy || !validated}>
              {t.emailLink}
            </button>
            {contactResult && (
              <p role="status">
                {t[contactResult === "success" ? "emailSent" : "emailFailed"]}
              </p>
            )}
          </form>
        )}
        <div ref={bottom} />
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (pending) {
            void deliver(pending);
            return;
          }
          if (!body.trim() || [...body].length > 8000 || !token) return;
          const command = {
            client_message_id: crypto.randomUUID(),
            body,
            create_key: crypto.randomUUID(),
            conversation_id: conversation.current?.id,
          };
          setPending(command);
          parentMessage({ type: "osc:pending", command });
          void deliver(command);
        }}
      >
        <textarea
          aria-label={t.placeholder}
          placeholder={t.placeholder}
          rows={2}
          value={body}
          maxLength={16000}
          disabled={Boolean(pending)}
          onInput={(e) => setBody(e.currentTarget.value)}
        />
        <button
          type="submit"
          disabled={
            sending ||
            unavailable ||
            !token ||
            (!pending && !body.trim()) ||
            [...body].length > 8000
          }
        >
          {failed ? t.retry : t.send} <span aria-hidden="true">↗</span>
        </button>
      </form>
      <footer>
        {emailAvailable && (
          <button
            type="button"
            disabled={!validated || sending || contactBusy}
            onClick={async () => {
              if (contactOpen) {
                setContactOpen(false);
                return;
              }
              setContactOpen(true);
              setContactBusy(true);
              setContactResult(undefined);
              try {
                const contact = await request("/contact");
                setContactName(contact.display_name ?? "");
                setContactEmail(contact.email ?? "");
              } catch {
                /* Optional fields remain editable if the read fails. */
              } finally {
                setContactBusy(false);
              }
            }}
          >
            {t.continueEmail}
          </button>
        )}
        {!continuation && (
          <button
            type="button"
            onClick={() => parentMessage({ type: "osc:request-reset" })}
            disabled={sending || !token}
          >
            {t.reset}
          </button>
        )}
        <a
          href="https://github.com/stufently/opensitechat.top"
          target="_blank"
          rel="noopener noreferrer"
        >
          {t.powered}
        </a>
      </footer>
    </section>
  );
}
if (continuation || (parentOrigin && /^[a-f0-9]{48}$/.test(siteKey)))
  render(<Widget />, document.getElementById("root")!);
