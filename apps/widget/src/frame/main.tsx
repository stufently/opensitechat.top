/** @jsxImportSource preact */
import { render } from "preact";
import { useState, useEffect, useRef, useCallback } from "preact/hooks";
import { ImagePicker, PrivateImage, type ImageAttachment } from "./images.js";
import "./style.css";
const params = new URLSearchParams(location.search),
  continuation = params.get("continuation") === "1",
  parentOrigin = continuation ? location.origin : (params.get("origin") ?? "");
let siteKey = params.get("site") ?? "";
const texts = {
  en: {
    image: "Image attachment",
    loadingImage: "Loading image…",
    imageUnavailable: "Image unavailable — retry",
    attachImage: "Attach image",
    uploading: "Uploading…",
    imageUploadFailed:
      "Upload failed. Up to three JPEG, PNG or WebP images, 5 MiB each.",
    imageReady: "Ready",
    imageRejected: "Rejected image",
    imageProcessing: "Processing…",
    removeImage: "Remove image",
    previousMessages: "Previous messages",
    typing: "Typing…",
    read: "Read",
    delivered: "Delivered",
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
    offline: "Leave a message — we’ll reply when available",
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
    aiActive: "AI assistant is replying",
    humanQueue: "Waiting for a team member",
    requestHuman: "Talk to a person",
    handoffFailed: "We could not request a team member. Please try again.",
  },
  ru: {
    aiActive: "Отвечает ИИ-помощник",
    humanQueue: "Ожидаем оператора",
    requestHuman: "Позвать оператора",
    handoffFailed: "Не удалось позвать оператора. Повторите запрос.",
    image: "Изображение",
    loadingImage: "Загружаем изображение…",
    imageUnavailable: "Изображение недоступно — повторить",
    attachImage: "Прикрепить изображение",
    uploading: "Загружаем…",
    imageUploadFailed:
      "Не удалось загрузить. До трёх JPEG, PNG или WebP, до 5 МиБ каждое.",
    imageReady: "Готово",
    imageRejected: "Изображение отклонено",
    imageProcessing: "Обрабатываем…",
    removeImage: "Убрать изображение",
    previousMessages: "Предыдущие сообщения",
    typing: "Печатает…",
    read: "Прочитано",
    delivered: "Доставлено",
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
    offline: "Оставьте сообщение — ответим, когда будем доступны",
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
  attachment_ids?: string[];
};
function validPending(value: any): value is Command {
  return (
    value &&
    typeof value.body === "string" &&
    [...value.body].length <= 8000 &&
    /^[0-9a-f-]{36}$/i.test(value.client_message_id) &&
    /^[0-9a-f-]{36}$/i.test(value.create_key) &&
    (!value.attachment_ids ||
      (Array.isArray(value.attachment_ids) &&
        value.attachment_ids.length <= 3 &&
        new Set(value.attachment_ids).size === value.attachment_ids.length &&
        value.attachment_ids.every(
          (id: unknown) =>
            typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id),
        ))) &&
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
  const [handlingMode, setHandlingMode] = useState<string>();
  const [handoffPending, setHandoffPending] = useState(false);
  const [handoffFailed, setHandoffFailed] = useState(false);
  const [opened, setOpened] = useState(continuation),
    [token, setToken] = useState<string>(),
    [validated, setValidated] = useState(false),
    [site, setSite] = useState<any>(),
    [language, setLanguage] = useState<"en" | "ru">(
      navigator.language.startsWith("ru") ? "ru" : "en",
    ),
    [body, setBody] = useState(""),
    [images, setImages] = useState<ImageAttachment[]>([]),
    [uploadingImage, setUploadingImage] = useState(false),
    [messages, setMessages] = useState<any[]>([]),
    [olderMessages, setOlderMessages] = useState<any[]>([]),
    [historyDone, setHistoryDone] = useState(false),
    [historyBusy, setHistoryBusy] = useState(false),
    [historyError, setHistoryError] = useState(false),
    [pending, setPending] = useState<Command>(),
    [sending, setSending] = useState(false),
    [failed, setFailed] = useState(false),
    [unavailable, setUnavailable] = useState(false),
    [connected, setConnected] = useState(false);
  const [peerTyping, setPeerTyping] = useState(false),
    [peerRead, setPeerRead] = useState("0"),
    [peerDelivered, setPeerDelivered] = useState("0");
  const [ephemeral, setEphemeral] = useState(continuation),
    [separate, setSeparate] = useState(false);
  const [emailAvailable, setEmailAvailable] = useState(false),
    [contactOpen, setContactOpen] = useState(false),
    [contactName, setContactName] = useState(""),
    [contactEmail, setContactEmail] = useState(""),
    [contactBusy, setContactBusy] = useState(false),
    [contactResult, setContactResult] = useState<"success" | "error">();
  const [operatorsAvailable, setOperatorsAvailable] = useState(false);
  const conversation = useRef<any>(undefined),
    cursor = useRef("0"),
    activeToken = useRef<string | undefined>(undefined),
    busy = useRef(false),
    catchUpAgain = useRef(false),
    deliveryBusy = useRef<string | undefined>(undefined),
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
    setHandlingMode(undefined);
    setHandoffPending(false);
    setHandoffFailed(false);
    cursor.current = "0";
    setMessages([]);
    setOlderMessages([]);
    setHistoryDone(false);
    setHistoryBusy(false);
    setHistoryError(false);
    setPending(undefined);
    setBody("");
    setImages([]);
    setUploadingImage(false);
    setPeerTyping(false);
    setPeerRead("0");
    setPeerDelivered("0");
    setSending(false);
    deliveryBusy.current = undefined;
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
          ...(options.body instanceof FormData
            ? {}
            : { "Content-Type": "application/json" }),
          Authorization: `Bearer ${requestToken}`,
          ...options.headers,
        },
      });
      const data = response.status === 204 ? null : await response.json();
      if (activeToken.current !== requestToken)
        throw new Error("SESSION_CHANGED");
      if (!response.ok) {
        if (response.status === 401) {
          clearIdentity();
          parentMessage({ type: "osc:renew" });
        }
        throw new Error(data?.error?.code ?? "UNAVAILABLE");
      }
      return data;
    },
    [clearIdentity],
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
          for (const event of history.items) {
            if (event.type === "conversation.handoff")
              setHandlingMode("human_queue");
            else if (event.type === "conversation.ai_resumed")
              setHandlingMode("ai_active");
            else if (event.type === "conversation.assigned")
              setHandlingMode(
                event.payload.assigned ? "human_active" : "human_queue",
              );
            else if (
              event.type === "message.created" &&
              event.payload.message?.sender_kind === "agent" &&
              event.payload.message.visibility !== "private"
            )
              setHandlingMode("human_active");
          }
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
      const sessionToken = activeToken.current;
      if (!sessionToken || deliveryBusy.current === sessionToken) return;
      deliveryBusy.current = sessionToken;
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
                  attachment_ids: command.attachment_ids ?? [],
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
                  attachment_ids: command.attachment_ids ?? [],
                },
              }),
            });
        if (
          !conversation.current ||
          conversation.current.id !== data.conversation.id
        ) {
          conversation.current = data.conversation;
          setHandlingMode(data.conversation.handling_mode);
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
        setImages([]);
        parentMessage({
          type: "osc:accepted",
          client_message_id: command.client_message_id,
          session_token: sessionToken,
        });
        await catchUp();
      } catch {
        if (activeToken.current === sessionToken) setFailed(true);
      } finally {
        if (activeToken.current === sessionToken) setSending(false);
        if (deliveryBusy.current === sessionToken)
          deliveryBusy.current = undefined;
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
        if (
          p.draft &&
          typeof p.draft.body === "string" &&
          [...p.draft.body].length <= 8000 &&
          Array.isArray(p.draft.images) &&
          p.draft.images.length <= 3 &&
          p.draft.images.every(
            (x: any) =>
              /^[0-9a-f-]{36}$/i.test(x?.id) &&
              ["processing", "ready", "rejected", "uploading"].includes(
                x.state,
              ),
          )
        ) {
          setBody(p.draft.body);
          setImages(p.draft.images);
        }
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
        setOperatorsAvailable(
          config.availability?.open === true &&
            config.availability?.operators_online === true,
        );
        setEmailAvailable(config.capabilities?.email_continuation === true);
        setLanguage(config.site.default_locale === "ru" ? "ru" : "en");
        if (!initialized) {
          const active = await request("/conversations/active");
          if (active.conversation) {
            conversation.current = active.conversation;
            setHandlingMode(active.conversation.handling_mode);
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
          if (p.type === "typing.updated") setPeerTyping(p.active === true);
          if (p.type === "receipt.updated") {
            setPeerRead((old) =>
              BigInt(p.read_public_seq) > BigInt(old) ? p.read_public_seq : old,
            );
            setPeerDelivered((old) =>
              BigInt(p.delivered_public_seq) > BigInt(old)
                ? p.delivered_public_seq
                : old,
            );
          }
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
    if (!token || !validated || !opened) return;
    let alive = true,
      busy = false;
    const timer = setInterval(async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const config = await request("/config");
        if (alive && activeToken.current === token) {
          setSite(config.site);
          setOperatorsAvailable(
            config.availability?.open === true &&
              config.availability?.operators_online === true,
          );
        }
      } catch {
        if (alive) setOperatorsAvailable(false);
      } finally {
        busy = false;
      }
    }, 25000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [token, validated, opened, request]);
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
    if (!token || !validated) return;
    parentMessage({
      type: "osc:draft",
      session_token: token,
      draft: { body, images },
    });
  }, [token, validated, body, images]);
  useEffect(() => {
    if (!token || !conversation.current || !messages.length) return;
    const acknowledge = () => {
      const value = cursor.current;
      if (conversation.current)
        void request(`/conversations/${conversation.current.id}/receipts`, {
          method: "POST",
          body: JSON.stringify({
            delivered_public_seq: value,
            read_public_seq: opened && !document.hidden ? value : "0",
          }),
        }).catch(() => {});
    };
    acknowledge();
    document.addEventListener("visibilitychange", acknowledge);
    return () => document.removeEventListener("visibilitychange", acknowledge);
  }, [messages, opened, token, request]);
  useEffect(() => {
    if (!token || !conversation.current || pending) return;
    const target = conversation.current.id;
    const timer = setTimeout(() => {
      if (activeToken.current !== token || conversation.current?.id !== target)
        return;
      void request(`/conversations/${target}/typing`, {
        method: "POST",
        body: JSON.stringify({ active: Boolean(body.trim()) && opened }),
      }).catch(() => {});
    }, 400);
    return () => clearTimeout(timer);
  }, [body, opened, token, pending, request]);
  const lastMessageId = messages.at(-1)?.id;
  useEffect(() => {
    if (opened && (lastMessageId || pending || contactOpen))
      bottom.current?.scrollIntoView({ behavior: "smooth" });
  }, [lastMessageId, pending, opened, contactOpen]);
  const historyMessages = [
    ...new Map([...olderMessages, ...messages].map((m) => [m.id, m])).values(),
  ].sort((a, b) =>
    BigInt(a.public_seq) < BigInt(b.public_seq)
      ? -1
      : BigInt(a.public_seq) > BigInt(b.public_seq)
        ? 1
        : 0,
  );
  async function loadPrevious() {
    if (!conversation.current || !historyMessages.length || historyBusy) return;
    const owner = activeToken.current;
    setHistoryBusy(true);
    setHistoryError(false);
    try {
      const page = await request(
        `/conversations/${conversation.current.id}/messages?before_message_id=${historyMessages[0].id}&limit=50`,
      );
      if (owner !== activeToken.current) return;
      setOlderMessages((old) => [...page.items, ...old]);
      setHistoryDone(page.next_before_message_id === null);
    } catch {
      if (owner === activeToken.current) setHistoryError(true);
    } finally {
      if (owner === activeToken.current) setHistoryBusy(false);
    }
  }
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
            <span
              className={
                connected && operatorsAvailable ? "dot" : "dot waiting"
              }
            />
            {connected
              ? operatorsAvailable
                ? t.online
                : t.offline
              : t.connecting}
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
      {(handlingMode === "ai_active" || handlingMode === "human_queue") && (
        <div className="ai-mode" role="status">
          <span>
            {handlingMode === "ai_active" ? t.aiActive : t.humanQueue}
          </span>
          {handlingMode === "ai_active" && (
            <button
              type="button"
              disabled={handoffPending}
              onClick={async () => {
                const target = conversation.current?.id;
                const sessionToken = activeToken.current;
                if (!target || !sessionToken || handoffPending) return;
                setHandoffPending(true);
                setHandoffFailed(false);
                try {
                  const result = await request(
                    `/conversations/${target}/handoff`,
                    { method: "POST", body: "{}" },
                  );
                  if (
                    activeToken.current === sessionToken &&
                    conversation.current?.id === target
                  ) {
                    conversation.current = result;
                    setHandlingMode(result.handling_mode);
                  }
                } catch {
                  if (activeToken.current === sessionToken)
                    setHandoffFailed(true);
                } finally {
                  if (activeToken.current === sessionToken)
                    setHandoffPending(false);
                }
              }}
            >
              {t.requestHuman}
            </button>
          )}
          {handoffFailed && <small role="alert">{t.handoffFailed}</small>}
        </div>
      )}
      <div className="history" aria-live="polite">
        {ephemeral && <p className="greeting">{t.ephemeral}</p>}
        {separate && <p className="greeting">{t.separate}</p>}
        <div className="greeting">
          {operatorsAvailable
            ? (site?.settings?.greeting ?? t.greeting)
            : (site?.settings?.offline_text ?? t.greeting)}
        </div>
        {unavailable && (
          <div className="error" role="alert">
            {t.unavailable}
          </div>
        )}
        {!!historyMessages.length && !historyDone && (
          <button
            type="button"
            disabled={historyBusy}
            onClick={() => void loadPrevious()}
          >
            {t.previousMessages}
          </button>
        )}
        {historyError && <p role="alert">{t.unavailable}</p>}
        {historyMessages.map((m) => (
          <article
            className={`message ${m.sender_kind === "visitor" ? "visitor" : "team"}`}
            key={m.id}
          >
            {m.sender_kind === "ai" && <small>AI</small>}
            <p>{m.body}</p>
            {token &&
              m.attachments?.map((image: ImageAttachment) => (
                <PrivateImage
                  key={image.id}
                  id={image.id}
                  token={token}
                  t={t}
                />
              ))}
            <time>
              {new Date(m.created_at).toLocaleTimeString(language, {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </time>
            {m.sender_kind === "visitor" &&
              m.public_seq &&
              BigInt(m.public_seq) <= BigInt(peerDelivered) && (
                <small>
                  {BigInt(m.public_seq) <= BigInt(peerRead)
                    ? t.read
                    : t.delivered}
                </small>
              )}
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
        {peerTyping && (
          <p role="status" className="typing-status">
            {t.typing}
          </p>
        )}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (pending) {
            void deliver(pending);
            return;
          }
          if (
            (!body.trim() && !images.length) ||
            [...body].length > 8000 ||
            !token ||
            uploadingImage ||
            images.some((x) => x.state !== "ready")
          )
            return;
          const command = {
            client_message_id: crypto.randomUUID(),
            body,
            create_key: crypto.randomUUID(),
            conversation_id: conversation.current?.id,
            attachment_ids: images.map((x) => x.id),
          };
          setPending(command);
          parentMessage({ type: "osc:pending", command, session_token: token });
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
            uploadingImage ||
            (!pending && images.some((x) => x.state !== "ready")) ||
            unavailable ||
            !token ||
            (!pending && !body.trim() && !images.length) ||
            [...body].length > 8000
          }
        >
          {failed ? t.retry : t.send} <span aria-hidden="true">↗</span>
        </button>
      </form>
      {token && (
        <ImagePicker
          key={token}
          items={images}
          onChange={setImages}
          request={request}
          conversationId={conversation.current?.id}
          disabled={Boolean(pending) || sending || !validated}
          onBusyChange={setUploadingImage}
          t={t}
        />
      )}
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
