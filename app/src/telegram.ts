/** Telegram alerts: connect or disconnect the chat that gets the signed-in wallet's notifications. */
import { api } from "./api.ts";
import { h, replace } from "./dom.ts";
import { icon } from "./icons.ts";
import { actionBtn, errorState, modal, toast } from "./ui.ts";

export function telegramDialog(): void {
  const body = h("div.recovery");
  modal({ title: "Telegram alerts", eyebrow: "Notifications", icon: "link", body });
  const note = h("p.help", icon("info"), "Telegram learns which wallet your chat belongs to, and reads the alerts: public task summaries, amounts and links.");

  const show = async (): Promise<void> => {
    const { linked } = await api.telegram();
    if (linked) {
      const disconnect = async () => {
        await api.telegramUnlink();
        toast("Telegram alerts disconnected", "info");
        await show();
      };
      replace(body, h("p", "Connected. Alerts about your tasks go to your Telegram chat."), note, actionBtn("Disconnect", disconnect, { variant: "danger", size: "sm" }));
      return;
    }
    replace(body, h("p", "Get a message when a delivery arrives or a review window is about to close."), note, actionBtn("Connect Telegram", connect, { variant: "primary", size: "sm" }));
  };

  const connect = async (): Promise<void> => {
    const { url } = await api.telegramLink();
    const check = async () => {
      if (!(await api.telegram()).linked) throw new Error("Not connected yet: press Start in the bot chat, then check again.");
      await show();
    };
    replace(
      body,
      h("p", "Open the bot and press Start. The link works once, for 10 minutes."),
      h("a.btn.btn-primary.btn-sm", { href: url, target: "_blank", rel: "noopener noreferrer" }, icon("external"), "Open Telegram"),
      actionBtn("I pressed Start", check, { size: "sm" }),
      note,
    );
  };

  const load = (): void => {
    replace(body, h("p", { role: "status" }, "Loading…"));
    show().catch((e) => replace(body, errorState(e, load)));
  };
  load();
}
