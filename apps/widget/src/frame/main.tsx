/** @jsxImportSource preact */
/** biome-ignore-all lint/suspicious/noArrayIndexKey: At most three configured starter slots have no stored identity or component state. */
import { render } from "preact";
import { useState, useEffect, useRef, useCallback } from "preact/hooks";
import { ImagePicker, PrivateImage, type ImageAttachment } from "./images.js";
import "./style.css";
import { InvitationSession, type InvitationRule } from "./engagement.js";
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
function isAbortError(error: unknown) {
  return (
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}
function isCancelled(error: unknown) {
  return (
    isAbortError(error) ||
    (error instanceof Error && error.message === "SESSION_CHANGED")
  );
}
function isDecimal(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/.test(value);
}
function isEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function Widget() {
  const [engagement, setEngagement] = useState<{
    starters: { label: string; text: string }[];
    invitation: InvitationRule | null;
  }>();
  const [engagementConsent, setEngagementConsent] = useState(false),
    [engagementPath, setEngagementPath] = useState<string>(),
    [invitationVisible, setInvitationVisible] = useState(false);
  const consentRef = useRef(false),
    openedRef = useRef(continuation),
    invitationSession = useRef<InvitationSession | undefined>(undefined);
  const [ratingState, setRatingState] = useState<{
      status: string;
      version: number;
      resolution_no: number;
      rating: "good" | "bad" | null;
      can_confirm_ai_resolution: boolean;
    }>(),
    [ratingBusy, setRatingBusy] = useState(false),
    [ratingError, setRatingError] = useState(false);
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
  const [resetPending, setResetPending] = useState(false);
  const conversation = useRef<any>(undefined),
    cursor = useRef("0"),
    historyGen = useRef(0),
    epochSeen = useRef<number | null>(null),
    floorSeen = useRef<string | null>(null),
    truncateHold = useRef<{ id: string; floor: string } | null>(null),
    activeToken = useRef<string | undefined>(undefined),
    busy = useRef<
      | {
          sessionToken: string;
          target: string;
          again: boolean;
          generation: number;
        }
      | undefined
    >(undefined),
    deliveryBusy = useRef<string | undefined>(undefined),
    resetGate = useRef<
      | {
          generation: number;
          token: string | undefined;
          finished?: Promise<void>;
        }
      | undefined
    >(undefined),
    ws = useRef<WebSocket | undefined>(undefined),
    bottom = useRef<HTMLDivElement>(null);
  const t = texts[language];
  const clearIdentity = useCallback(() => {
    historyGen.current += 1;
    epochSeen.current = null;
    floorSeen.current = null;
    truncateHold.current = null;
    activeToken.current = undefined;
    setToken(undefined);
    setValidated(false);
    setConnected(false);
    busy.current = undefined;
    resetGate.current = undefined;
    setResetPending(false);
    conversation.current = undefined;
    setHandlingMode(undefined);
    setRatingState(undefined);
    setRatingError(false);
    setRatingBusy(false);
    consentRef.current = false;
    setEngagementConsent(false);
    setEngagementPath(undefined);
    setInvitationVisible(false);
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
      const rotation = resetGate.current;
      if (
        response.status === 401 &&
        typeof requestToken === "string" &&
        path !== "/identify" &&
        path !== "/reset" &&
        rotation?.finished &&
        rotation.token === requestToken &&
        rotation.generation === historyGen.current
      ) {
        // The server revokes the old credential before the replacement HTTP
        // response arrives. Let the bounded rotation settle before treating an
        // ordinary in-flight request's 401 as a failure of the current session.
        await rotation.finished;
      }
      if (activeToken.current !== requestToken)
        throw new Error("SESSION_CHANGED");
      if (!response.ok) {
        if (response.status === 401) {
          clearIdentity();
          parentMessage({ type: "osc:renew", token: requestToken });
        }
        throw new Error(data?.error?.code ?? "UNAVAILABLE");
      }
      return data;
    },
    [clearIdentity],
  );
  const catchUp = useCallback(
    async function catchUp() {
      const target = conversation.current?.id,
        sessionToken = activeToken.current;
      if (!target || !sessionToken) return false;
      const running = busy.current;
      if (running?.sessionToken === sessionToken && running.target === target) {
        running.again = true;
        return false;
      }
      const generation = historyGen.current;
      const owner = { sessionToken, target, again: false, generation };
      busy.current = owner;
      const ownsConversation = () =>
        busy.current === owner &&
        activeToken.current === sessionToken &&
        conversation.current?.id === target &&
        historyGen.current === generation;
      try {
        let more = true,
          rounds = 0;
        while (more && rounds++ < 10) {
          const history = await request(
            `/conversations/${target}/events?cursor=${cursor.current}`,
          );
          if (!ownsConversation()) return false;
          if (historyGen.current !== generation) return false;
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
              if (
                e.type === "message.created" &&
                e.payload.message &&
                e.payload.message.visibility !== "private"
              )
                byId.set(e.payload.message.id, e.payload.message);
            return [...byId.values()].slice(-200);
          });
        }
        if (historyGen.current !== generation) return false;
        if (more) owner.again = true;
        try {
          const rating = await request(`/conversations/${target}/csat`);
          if (ownsConversation()) {
            setRatingState(rating);
            conversation.current = {
              ...conversation.current,
              version: rating.version,
              status: rating.status,
              resolution_no: rating.resolution_no,
            };
          }
          if (!ownsConversation()) return false;
        } catch (error) {
          if (isCancelled(error)) return false;
          if (ownsConversation()) setRatingState(undefined);
        }
        return ownsConversation() && !more;
      } catch (error) {
        if (isCancelled(error)) return false;
        if (ownsConversation()) setConnected(false);
        return false;
      } finally {
        if (busy.current === owner) {
          const drain = owner.again && ownsConversation();
          busy.current = undefined;
          if (drain) void catchUp();
        }
      }
    },
    [request],
  );
  const deliver = useCallback(
    async (command: Command) => {
      const sessionToken = activeToken.current;
      const generation = historyGen.current;
      if (!sessionToken || deliveryBusy.current === sessionToken) return;
      deliveryBusy.current = sessionToken;
      setSending(true);
      setFailed(false);
      try {
        const create = (next: Command) =>
          request("/conversations", {
            method: "POST",
            headers: { "Idempotency-Key": next.create_key },
            body: JSON.stringify({
              first_message: {
                client_message_id: next.client_message_id,
                body: next.body,
                attachment_ids: next.attachment_ids ?? [],
              },
            }),
          });
        let data: any;
        if (command.conversation_id) {
          try {
            data = await request(
              `/conversations/${command.conversation_id}/messages`,
              {
                method: "POST",
                body: JSON.stringify({
                  client_message_id: command.client_message_id,
                  body: command.body,
                  attachment_ids: command.attachment_ids ?? [],
                }),
              },
            );
          } catch (error) {
            if (
              !(error instanceof Error) ||
              error.message !== "NEW_CONVERSATION_REQUIRED" ||
              activeToken.current !== sessionToken
            )
              throw error;
            const next = {
              ...command,
              conversation_id: undefined,
              create_key: crypto.randomUUID(),
            };
            // Persist the new command before sending so retry/reload reuses its key.
            setPending(next);
            parentMessage({
              type: "osc:pending",
              command: next,
              session_token: sessionToken,
            });
            data = await create(next);
          }
        } else data = await create(command);
        if (
          historyGen.current !== generation ||
          activeToken.current !== sessionToken
        )
          return;
        if (
          !conversation.current ||
          conversation.current.id !== data.conversation.id
        ) {
          conversation.current = data.conversation;
          setHandlingMode(data.conversation.handling_mode);
          cursor.current = "0";
          setMessages([]);
          setOlderMessages([]);
          setHistoryDone(false);
          setHistoryBusy(false);
          setHistoryError(false);
          setRatingState(undefined);
          setRatingError(false);
          setRatingBusy(false);
          setHandoffPending(false);
          setHandoffFailed(false);
          setPeerTyping(false);
          setPeerRead("0");
          setPeerDelivered("0");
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
      } catch (error) {
        if (isCancelled(error) || historyGen.current !== generation) return;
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
      if (
        p?.type === "osc:engagement-path" &&
        consentRef.current &&
        p.session_token === activeToken.current &&
        typeof p.pathname === "string" &&
        p.pathname.length <= 2048 &&
        p.pathname.startsWith("/") &&
        !/[?#\\]/.test(p.pathname) &&
        ![...p.pathname].some(
          (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
        )
      )
        setEngagementPath(p.pathname);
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
        if (route) {
          const replacesSession =
            p.method === "identify" || p.method === "reset";
          let finishRotation = () => {};
          const finished = replacesSession
            ? new Promise<void>((resolve) => {
                finishRotation = resolve;
              })
            : undefined;
          const controller = replacesSession
            ? new AbortController()
            : undefined;
          const rotationTimer = controller
            ? setTimeout(() => controller.abort(), 15000)
            : undefined;
          const resetOwner = replacesSession
            ? {
                generation: historyGen.current,
                token: activeToken.current,
                finished,
              }
            : undefined;
          if (resetOwner) {
            resetGate.current = resetOwner;
            setResetPending(true);
          }
          void request(route.path, {
            method: route.method,
            body: JSON.stringify(p.data),
            signal: controller?.signal,
          })
            .then((result) => {
              if (replacesSession) {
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
            )
            .finally(() => {
              if (rotationTimer) clearTimeout(rotationTimer);
              finishRotation();
              if (
                resetOwner &&
                resetGate.current === resetOwner &&
                historyGen.current === resetOwner.generation &&
                activeToken.current === resetOwner.token
              ) {
                resetGate.current = undefined;
                setResetPending(false);
              }
            });
        }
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
        if (!alive || activeToken.current !== token) return;
        if (
          config.site.public_key !== siteKey ||
          (!continuation && !config.allowed_origins.includes(parentOrigin))
        ) {
          setUnavailable(true);
          return;
        }
        setSite(config.site);
        setEngagement(config.engagement);
        setOperatorsAvailable(
          config.availability?.open === true &&
            config.availability?.operators_online === true,
        );
        setEmailAvailable(config.capabilities?.email_continuation === true);
        setLanguage(config.site.default_locale === "ru" ? "ru" : "en");
        if (!initialized) {
          const generation = historyGen.current;
          const active = await request("/conversations/recent");
          if (!alive || activeToken.current !== token) return;
          const held = truncateHold.current;
          const heldHere = Boolean(
            held && active.conversation && held.id === active.conversation.id,
          );
          if (generation !== historyGen.current && !heldHere) return;
          if (active.conversation) {
            conversation.current = active.conversation;
            setHandlingMode(active.conversation.handling_mode);
            if (heldHere && held) {
              cursor.current = held.floor;
              setMessages([]);
              setOlderMessages([]);
              setHistoryDone(false);
              setHistoryError(false);
            } else {
              cursor.current =
                BigInt(active.conversation.last_public_seq) > 200n
                  ? String(BigInt(active.conversation.last_public_seq) - 200n)
                  : "0";
            }
            const restoreGen = historyGen.current;
            if (!(await catchUp())) {
              if (historyGen.current !== restoreGen) return;
              throw new Error("RESTORATION_INCOMPLETE");
            }
          }
          initialized = true;
        }
        if (!alive || activeToken.current !== token) return;
        setValidated(true);
        const credential = await request("/ws-ticket", {
          method: "POST",
          body: JSON.stringify({}),
        });
        if (!alive || activeToken.current !== token) return;
        const socket = new WebSocket(config.websocket_url);
        const replaced = ws.current;
        ws.current = socket;
        if (replaced && replaced !== socket) replaced.close();
        socket.onopen = () =>
          socket.send(
            JSON.stringify({
              type: "authenticate",
              ticket: credential.ticket,
              conversation_id: conversation.current?.id,
            }),
          );
        socket.onmessage = (e) => {
          if (!alive || activeToken.current !== token) return;
          const p = JSON.parse(e.data);
          if (p.type === "ready") setConnected(true);
          const currentConversation =
            conversation.current &&
            p.conversation_id === conversation.current.id;
          if (currentConversation && p.type === "typing.updated")
            setPeerTyping(p.active === true);
          if (currentConversation && p.type === "receipt.updated") {
            setPeerRead((old) =>
              BigInt(p.read_public_seq) > BigInt(old) ? p.read_public_seq : old,
            );
            setPeerDelivered((old) =>
              BigInt(p.delivered_public_seq) > BigInt(old)
                ? p.delivered_public_seq
                : old,
            );
          }
          if (currentConversation && p.type === "cursor") void catchUp();
          if (p.type === "history.truncated") {
            if (
              typeof p.conversation_id !== "string" ||
              p.conversation_id.length === 0
            )
              return;
            if (
              conversation.current?.id &&
              p.conversation_id !== conversation.current.id
            )
              return;
            if (!isDecimal(p.retention_floor) || !isEpoch(p.visibility_epoch))
              return;
            const epoch = p.visibility_epoch;
            const floor = p.retention_floor;
            const prev = epochSeen.current;
            if (prev !== null && epoch < prev) return;
            const sameFloor =
              floorSeen.current !== null &&
              BigInt(floorSeen.current) === BigInt(floor);
            if (prev !== null && prev === epoch && sameFloor) return;
            const initial = prev === null;
            epochSeen.current = epoch;
            floorSeen.current = floor;
            if (initial && epoch === 0) {
              truncateHold.current = null;
              return;
            }
            historyGen.current += 1;
            truncateHold.current = { id: p.conversation_id, floor };
            if (conversation.current?.id !== p.conversation_id) return;
            cursor.current = floor;
            setMessages([]);
            setOlderMessages([]);
            setHistoryDone(false);
            setHistoryError(false);
            busy.current = undefined;
            setHistoryBusy(false);
            void catchUp();
          }
        };
        socket.onclose = (event) => {
          if (!alive || socket !== ws.current || activeToken.current !== token)
            return;
          if (event.code === 1008) {
            alive = false;
            clearTimeout(reconnect);
            setConnected(false);
            clearIdentity();
            parentMessage({ type: "osc:renew", token });
            return;
          }
          setConnected(false);
          clearTimeout(reconnect);
          reconnect = setTimeout(() => void connect(), 2500);
        };
      } catch (error) {
        if (isCancelled(error)) return;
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
  }, [token, request, catchUp, clearIdentity]);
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
          setEngagement(config.engagement);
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
    if (!site || invitationSession.current) return;
    let local: Storage | undefined, session: Storage | undefined;
    try {
      local = localStorage;
    } catch {}
    try {
      session = sessionStorage;
    } catch {}
    invitationSession.current = new InvitationSession(
      `osc:engagement:${parentOrigin}:${siteKey}`,
      local,
      session,
    );
  }, [site]);
  useEffect(() => {
    if (!engagementConsent || !token || continuation) return;
    parentMessage({
      type: "osc:engagement-context",
      consent: true,
      session_token: token,
    });
  }, [engagementConsent, token]);
  const invitationEnabled = engagement?.invitation?.enabled ?? false,
    invitationPrefix = engagement?.invitation?.path_prefix ?? "/",
    invitationDelay = engagement?.invitation?.delay_seconds ?? 30,
    invitationText = engagement?.invitation?.text ?? "";
  useEffect(() => {
    if (!invitationEnabled || !engagementConsent || !validated || unavailable)
      setInvitationVisible(false);
  }, [invitationEnabled, engagementConsent, validated, unavailable]);
  useEffect(() => {
    const rule = {
      enabled: invitationEnabled,
      path_prefix: invitationPrefix,
      delay_seconds: invitationDelay,
      text: invitationText,
    };
    if (
      !validated ||
      !engagementConsent ||
      !engagementPath ||
      !rule?.enabled ||
      opened ||
      continuation
    )
      return;
    const started = Date.now();
    const timer = setTimeout(() => {
      if (
        !openedRef.current &&
        invitationSession.current?.mayShow(
          rule,
          engagementPath,
          consentRef.current,
          Date.now() - started,
          Date.now(),
        )
      ) {
        invitationSession.current.markShown();
        setInvitationVisible(true);
      }
    }, rule.delay_seconds * 1000);
    return () => clearTimeout(timer);
  }, [
    validated,
    engagementConsent,
    engagementPath,
    invitationEnabled,
    invitationPrefix,
    invitationDelay,
    invitationText,
    opened,
  ]);
  useEffect(() => {
    if (!opened)
      parentMessage({ type: "osc:invitation", visible: invitationVisible });
  }, [opened, invitationVisible]);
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
    const owner = activeToken.current,
      target = conversation.current.id;
    const generation = historyGen.current;
    const ownsConversation = () =>
      owner === activeToken.current &&
      conversation.current?.id === target &&
      historyGen.current === generation;
    setHistoryBusy(true);
    setHistoryError(false);
    try {
      const page = await request(
        `/conversations/${target}/messages?before_message_id=${historyMessages[0].id}&limit=50`,
      );
      if (!ownsConversation()) return;
      const visible = page.items.filter(
        (item: { visibility?: string }) => item.visibility !== "private",
      );
      setOlderMessages((old) => [...visible, ...old]);
      setHistoryDone(page.next_before_message_id === null);
    } catch (error) {
      if (!isCancelled(error) && ownsConversation()) setHistoryError(true);
    } finally {
      if (historyGen.current === generation) setHistoryBusy(false);
    }
  }
  function toggle(open: boolean) {
    openedRef.current = open;
    if (open) setInvitationVisible(false);
    setOpened(open);
    parentMessage({ type: "osc:open", open });
  }
  function sendStarter(text: string) {
    if (
      resetGate.current ||
      !token ||
      !validated ||
      pending ||
      sending ||
      historyMessages.length
    )
      return;
    const command = {
      client_message_id: crypto.randomUUID(),
      body: text,
      create_key: crypto.randomUUID(),
    };
    setPending(command);
    parentMessage({ type: "osc:pending", command, session_token: token });
    void deliver(command);
  }
  async function rate(rating: "good" | "bad") {
    const target = conversation.current?.id,
      owner = activeToken.current;
    if (!target || !ratingState || ratingBusy) return;
    setRatingBusy(true);
    setRatingError(false);
    try {
      await request(`/conversations/${target}/csat`, {
        method: "POST",
        body: JSON.stringify({
          resolution_no: ratingState.resolution_no,
          rating,
        }),
      });
      if (activeToken.current === owner && conversation.current?.id === target)
        await catchUp();
    } catch {
      if (
        activeToken.current === owner &&
        conversation.current?.id === target
      ) {
        setRatingError(true);
        await catchUp();
      }
    } finally {
      if (activeToken.current === owner && conversation.current?.id === target)
        setRatingBusy(false);
    }
  }
  async function confirmAI() {
    const target = conversation.current?.id,
      owner = activeToken.current;
    if (!target || !ratingState?.can_confirm_ai_resolution || ratingBusy)
      return;
    setRatingBusy(true);
    setRatingError(false);
    try {
      await request(`/conversations/${target}/ai/confirmed`, {
        method: "POST",
        body: JSON.stringify({ expected_version: ratingState.version }),
      });
      if (activeToken.current === owner && conversation.current?.id === target)
        await catchUp();
    } catch {
      if (
        activeToken.current === owner &&
        conversation.current?.id === target
      ) {
        setRatingError(true);
        await catchUp();
      }
    } finally {
      if (activeToken.current === owner && conversation.current?.id === target)
        setRatingBusy(false);
    }
  }
  if (!opened)
    return (
      <>
        {invitationVisible && (
          <aside
            className="invitation"
            aria-label={
              language === "ru" ? "Приглашение в чат" : "Chat invitation"
            }
          >
            <p>{engagement?.invitation?.text}</p>
            <button
              type="button"
              onClick={() => {
                setInvitationVisible(false);
                toggle(true);
              }}
            >
              {t.support}
            </button>
            <button
              type="button"
              aria-label={
                language === "ru"
                  ? "Скрыть приглашение на 24 часа"
                  : "Dismiss invitation for 24 hours"
              }
              onClick={() => {
                invitationSession.current?.dismiss(Date.now());
                setInvitationVisible(false);
              }}
            >
              ×
            </button>
          </aside>
        )}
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
      </>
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
                  if (
                    activeToken.current === sessionToken &&
                    conversation.current?.id === target
                  )
                    setHandoffFailed(true);
                } finally {
                  if (
                    activeToken.current === sessionToken &&
                    conversation.current?.id === target
                  )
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
        {!continuation && !!engagement?.invitation?.enabled && (
          <label className="engagement-consent">
            <input
              type="checkbox"
              checked={engagementConsent}
              onChange={(event) => {
                const consent = event.currentTarget.checked;
                consentRef.current = consent;
                setEngagementConsent(consent);
                if (!consent) {
                  setEngagementPath(undefined);
                  setInvitationVisible(false);
                }
              }}
            />
            {language === "ru"
              ? "Разрешить приглашение в чат по пути этой страницы"
              : "Allow a chat invitation based on this page path"}
          </label>
        )}
        {!historyMessages.length &&
          !pending &&
          engagement?.starters.map((starter, index) => (
            <div className="starter" key={index}>
              <p>{starter.text}</p>
              <button
                type="button"
                disabled={!validated || sending || resetPending}
                onClick={() => sendStarter(starter.text)}
              >
                {starter.label}
              </button>
            </div>
          ))}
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
              if (resetGate.current || contactBusy) return;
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
                disabled={contactBusy || resetPending}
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
                disabled={contactBusy || resetPending}
              />
            </label>
            <button
              type="submit"
              disabled={contactBusy || resetPending || !validated}
            >
              {t.emailLink}
            </button>
            {contactResult && (
              <p role="status">
                {t[contactResult === "success" ? "emailSent" : "emailFailed"]}
              </p>
            )}
          </form>
        )}
        {ratingState?.can_confirm_ai_resolution && (
          <button
            type="button"
            disabled={ratingBusy}
            onClick={() => void confirmAI()}
          >
            {language === "ru" ? "Помогло" : "Helped"}
          </button>
        )}
        {ratingState?.status === "resolved" &&
          ratingState.resolution_no > 0 && (
            <section
              className="csat"
              aria-label={
                language === "ru" ? "Оценка обслуживания" : "Service rating"
              }
            >
              <p>
                {language === "ru" ? "Как вам помощь?" : "How was the help?"}
              </p>
              {ratingState.rating ? (
                <p role="status">
                  {ratingState.rating === "good"
                    ? language === "ru"
                      ? "Хорошо"
                      : "Good"
                    : language === "ru"
                      ? "Плохо"
                      : "Bad"}
                </p>
              ) : (
                <>
                  <button
                    type="button"
                    disabled={ratingBusy}
                    onClick={() => void rate("good")}
                  >
                    {language === "ru" ? "Хорошо" : "Good"}
                  </button>
                  <button
                    type="button"
                    disabled={ratingBusy}
                    onClick={() => void rate("bad")}
                  >
                    {language === "ru" ? "Плохо" : "Bad"}
                  </button>
                </>
              )}
            </section>
          )}
        {ratingError && (
          <p role="alert">
            {language === "ru"
              ? "Не удалось сохранить оценку. Повторите запрос."
              : "Could not save feedback. Please try again."}
          </p>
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
          if (resetGate.current || !validated) return;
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
          disabled={Boolean(pending) || resetPending}
          onInput={(e) => setBody(e.currentTarget.value)}
        />
        <button
          type="submit"
          disabled={
            resetPending ||
            sending ||
            uploadingImage ||
            (!pending && images.some((x) => x.state !== "ready")) ||
            unavailable ||
            !token ||
            !validated ||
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
          disabled={Boolean(pending) || sending || resetPending || !validated}
          onBusyChange={setUploadingImage}
          t={t}
        />
      )}
      <footer>
        {emailAvailable && (
          <button
            type="button"
            disabled={!validated || sending || contactBusy || resetPending}
            onClick={async () => {
              if (resetGate.current) return;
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
            onClick={(event) => {
              event.currentTarget.disabled = true;
              resetGate.current = {
                generation: historyGen.current,
                token: activeToken.current,
              };
              setResetPending(true);
              parentMessage({ type: "osc:request-reset" });
            }}
            disabled={sending || !token || resetPending}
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
