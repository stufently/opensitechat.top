self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      let payload;
      try {
        payload = event.data.json();
      } catch {
        return;
      }
      let target;
      try {
        target = new URL(payload.dashboard_url, self.location.origin);
      } catch {
        return;
      }
      if (
        target.origin !== self.location.origin ||
        target.pathname !== "/inbox" ||
        !/^[0-9a-f-]{36}$/i.test(
          target.searchParams.get("workspace_id") || "",
        ) ||
        target.searchParams.get("conversation_id") !==
          payload.conversation_id ||
        !/^[0-9a-f-]{36}$/i.test(payload.conversation_id || "")
      )
        return;
      await self.registration.showNotification("OpenSiteChat", {
        body: self.navigator.language.startsWith("ru")
          ? "Новое событие поддержки"
          : "New support event",
        tag: payload.event_id,
        data: { url: target.href },
      });
    })(),
  );
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    (async () => {
      const target = new URL(event.notification.data.url);
      if (
        target.origin !== self.location.origin ||
        target.pathname !== "/inbox"
      )
        return;
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      const existing = windows.find(
        (client) => new URL(client.url).origin === target.origin,
      );
      if (existing) {
        await existing.navigate(target.href);
        await existing.focus();
      } else await self.clients.openWindow(target.href);
    })(),
  );
});
