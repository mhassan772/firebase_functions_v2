/// Pieces of the account page: the sign-in gate, the account line, notices, links and regions that
/// update in place.

import { signOut } from "firebase/auth";

import { getSession, restoredSignIn, signedInUser, type Session, type SignedIn } from "../auth/session";
import { renderSignIn, type MountedView } from "../auth/signIn";
import { STORE_SUBSCRIPTION_LINKS } from "../delete/storeSubscriptions";
import { h, ltr } from "../dom";
import { STRINGS, type Lang, type Strings } from "../i18n";
import { exchangeWebHandoff } from "./api";
import { asksWhichAccount, dropPass, exchangeFailure, gateStart, handoffCodeIn, keepPass, passExpired, passFromAnswer, readPass, type CheckoutPass } from "./pass";
import { refusalFrom, storeWords, termsHref, termsSentence, type StorePlatform } from "./logic";

// ---------------------------------------------------------------------------
// The gate: the same sign-in as `/delete`'s (session persistence, guests never count), or a
// checkout pass the app handed over, with which no Firebase user is needed.

/// `choosing` asks someone signed in here whether to continue as the pass's account instead.
/// `opening` and `openFailed` are the exchange of the app's code: running, or unanswered.
export type GatePhase = "loading" | "opening" | "initFailed" | "openFailed" | "signedOut" | "signedIn" | "choosing" | "buying";

/// Why the sign-in shows in place of the offer, as the string that says it.
export type GateNotice = "codeInvalid" | "openOfferFailed" | "passEnded" | "passEndedSubscribed" | "passEndedPaying";

export interface Gate {
  readonly phase: GatePhase;
  readonly session: Session | null;
  readonly signedIn: SignedIn | null;
  /// The checkout pass while buying with one.
  readonly pass: CheckoutPass | null;
  readonly notice: GateNotice | null;
  /// The two accounts while asking which one to continue with.
  readonly choice: { pass: CheckoutPass; signedIn: SignedIn } | null;
  /// The sign-in view's container while signed out.
  readonly signInSlot: HTMLElement | null;
  start(): Promise<void>;
  signOut(message?: string): Promise<void>;
  /// Drops the pass and shows the sign-in, under `notice` when there is something to explain.
  endPass(notice: GateNotice | null): Promise<void>;
  /// The answer to `choice`: the pass's account, which signs the other one out of this tab, or the
  /// account signed in, which drops the pass.
  choose(account: "pass" | "session"): Promise<void>;
  /// Re-renders the sign-in view after a language switch.
  refresh(): void;
}

export interface GateChange {
  /// Where focus goes after the page re-renders.
  focus?: string;
  announce?: string;
}

/// How often an expired pass checks whether the payment that was running has finished.
const EXPIRED_RECHECK_MS = 5000;

const tabStore = () => sessionStorage;

/// The code in the address, taken out of it at once so it is not in the history, a screenshot or a
/// copied link.
export function takeHandoffCode(): string | null {
  const code = handoffCodeIn(location.hash);
  if (code !== null) history.replaceState(history.state, "", location.pathname + location.search);
  return code;
}

export function createGate(options: {
  lang: () => Lang;
  onChange: (change: GateChange) => void;
  /// A payment or another action is running, so an expired pass waits for it.
  busy: () => boolean;
  /// The pass ran out while its page was idle; the page answers with `endPass`.
  onPassExpired: () => void;
}): Gate {
  let phase: GatePhase = "loading";
  let session: Session | null = null;
  let signedIn: SignedIn | null = null;
  let pass: CheckoutPass | null = null;
  let notice: GateNotice | null = null;
  let choice: Gate["choice"] = null;
  /// Kept in memory only, so a try that got no answer can be repeated.
  let code: string | null = null;
  let view: { slot: HTMLElement; view: MountedView<SignedIn> } | null = null;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  /// Bumped by every start, so one that a newer code overtook changes nothing.
  let startId = 0;

  function enterSignedOut(change: GateChange) {
    const current = session!;
    signedIn = null;
    phase = "signedOut";
    const slot = h("div", { class: "slot" });
    const mounted = renderSignIn(slot, current.auth, { lang: options.lang, idPrefix: "signin" });
    view = { slot, view: mounted };
    options.onChange({ focus: change.focus ?? "#signin-heading", announce: change.announce });
    void mounted.result.then((result) => {
      if (phase !== "signedOut" || view?.view !== mounted) return;
      signedIn = result;
      phase = "signedIn";
      view = null;
      notice = null;
      options.onChange({ announce: STRINGS[options.lang()].signedInAnnouncement });
    });
  }

  function enterBuying(held: CheckoutPass) {
    pass = held;
    signedIn = null;
    phase = "buying";
    watchExpiry(held, held.expiresAt - Date.now());
    options.onChange({ focus: "h1" });
  }

  /// With a pass in hand: straight to buying, unless the tab is signed in as someone else, who is
  /// never replaced without being asked.
  async function admit(run: number, auth: Session["auth"], held: CheckoutPass) {
    const restored = await restoreSession(auth);
    if (run !== startId) return;
    if (!restored || !asksWhichAccount(held, restored.user)) {
      enterBuying(held);
      return;
    }
    choice = { pass: held, signedIn: restored };
    phase = "choosing";
    watchExpiry(held, held.expiresAt - Date.now());
    options.onChange({ focus: "#choice-heading" });
  }

  /// The tab's own sign-in, or null for none and for one whose token can no longer refresh, which
  /// counts as signed out.
  async function restoreSession(auth: Session["auth"]): Promise<SignedIn | null> {
    const user = signedInUser(auth);
    if (!user) return null;
    try {
      return await restoredSignIn(user);
    } catch {
      await signOut(auth).catch(() => undefined);
      return null;
    }
  }

  /// Back to the account signed in here, without the pass.
  function keepSession(kept: SignedIn, why: GateNotice | null) {
    forgetPass();
    choice = null;
    notice = why;
    signedIn = kept;
    phase = "signedIn";
    options.onChange({ focus: "h1", announce: noticeText() });
  }

  function watchExpiry(held: CheckoutPass, wait: number) {
    clearTimeout(expiry);
    expiry = setTimeout(() => {
      if (pass !== held && choice?.pass !== held) return;
      if (!passExpired(held, Date.now())) watchExpiry(held, held.expiresAt - Date.now());
      else if (choice) keepSession(choice.signedIn, "passEnded");
      else if (options.busy()) watchExpiry(held, EXPIRED_RECHECK_MS);
      else options.onPassExpired();
    }, Math.max(0, wait));
  }

  function forgetPass() {
    clearTimeout(expiry);
    pass = null;
    dropPass(tabStore);
  }

  function noticeText(): string | undefined {
    return notice ? STRINGS[options.lang()][notice] : undefined;
  }

  /// Exchanges the code; true when the page is now buying or waits for another try.
  async function exchange(run: number, { app, auth }: Session, held: string): Promise<boolean> {
    phase = "opening";
    options.onChange({ focus: "h1" });
    let failure: ReturnType<typeof exchangeFailure>;
    try {
      const answer = passFromAnswer(await exchangeWebHandoff(app, held), Date.now());
      if (run !== startId) return true;
      if (answer) {
        code = null;
        keepPass(tabStore, answer);
        await admit(run, auth, answer);
        return true;
      }
      failure = "openFailed";
    } catch (error) {
      if (run !== startId) return true;
      failure = exchangeFailure(refusalFrom(error));
    }
    if (failure === "retry") {
      phase = "openFailed";
      options.onChange({ focus: "h1", announce: STRINGS[options.lang()].networkTitle });
      return true;
    }
    code = null;
    notice = failure === "codeInvalid" ? "codeInvalid" : "openOfferFailed";
    return false;
  }

  const gate: Gate = {
    get phase() {
      return phase;
    },
    get session() {
      return session;
    },
    get signedIn() {
      return signedIn;
    },
    get pass() {
      return pass;
    },
    get notice() {
      return notice;
    },
    get choice() {
      return choice;
    },
    get signInSlot() {
      return view?.slot ?? null;
    },
    async start() {
      const run = ++startId;
      const taken = takeHandoffCode();
      if (taken !== null) {
        // A new code may be another account's: the pass from before never outlives it.
        code = taken;
        forgetPass();
      }
      phase = "loading";
      signedIn = null;
      view = null;
      notice = null;
      choice = null;
      options.onChange({});
      try {
        session = await getSession();
      } catch {
        if (run !== startId) return;
        phase = "initFailed";
        options.onChange({ focus: "h1" });
        return;
      }
      if (run !== startId) return;
      session.auth.languageCode = options.lang();
      const stored = readPass(tabStore, Date.now());
      switch (gateStart(code, stored)) {
        case "exchange":
          if (await exchange(run, session, code!)) return;
          break;
        case "codeInvalid":
          code = null;
          notice = "codeInvalid";
          break;
        case "pass":
          await admit(run, session.auth, stored!);
          return;
        case "session":
          break;
      }
      const restored = await restoreSession(session.auth);
      if (run !== startId) return;
      if (restored) {
        signedIn = restored;
        phase = "signedIn";
        options.onChange({ focus: "h1", announce: noticeText() });
      } else {
        enterSignedOut({ focus: "h1", announce: noticeText() });
      }
    },
    async signOut(message) {
      if (!session) return;
      notice = null;
      await signOut(session.auth).catch(() => undefined);
      enterSignedOut({ announce: message });
    },
    async endPass(why) {
      if (!session) return;
      clearTimeout(expiry);
      dropPass(tabStore);
      const run = startId;
      // Anyone signed in on this tab is not who was buying, so the sign-in starts afresh.
      await signOut(session.auth).catch(() => undefined);
      if (run !== startId) return;
      pass = null;
      notice = why;
      enterSignedOut({ announce: noticeText() });
    },
    async choose(account) {
      if (!choice || !session) return;
      const asked = choice;
      if (account === "session") {
        keepSession(asked.signedIn, null);
        return;
      }
      choice = null;
      const run = startId;
      await signOut(session.auth).catch(() => undefined);
      if (run === startId) enterBuying(asked.pass);
    },
    refresh() {
      if (session) session.auth.languageCode = options.lang();
      view?.view.refresh();
    },
  };
  return gate;
}

/// The gate's notice, above the sign-in or, on a tab already signed in, above the account.
export function gateNotice(gate: Gate, s: Strings): HTMLElement | null {
  return gate.notice ? notice("warn", s, h("p", {}, s[gate.notice])) : null;
}

/// What the page shows while the gate is not signed in: a spinner, a retry, or the sign-in view.
export function gateStep(gate: Gate, s: Strings, retry: () => void): Node[] {
  switch (gate.phase) {
    case "loading":
      return loadingStep(s.checkingSignIn);
    case "opening":
      return loadingStep(s.openingOffer);
    case "initFailed":
    case "openFailed":
      return [
        notice("danger", s, h("p", { class: "strong" }, gate.phase === "openFailed" ? s.networkTitle : s.signInFailedTitle), h("p", {}, s.networkBody)),
        h("button", { type: "button", id: "init-retry", class: "btn", onclick: retry }, s.retry),
      ];
    case "signedOut":
      return gate.signInSlot ? [gate.signInSlot] : [];
    case "choosing":
      return gate.choice ? choiceStep(gate, gate.choice, s) : [];
    case "signedIn":
    case "buying":
      return [];
  }
}

/// Which account to continue with, each button naming its own.
function choiceStep(gate: Gate, choice: NonNullable<Gate["choice"]>, s: Strings): Node[] {
  const { user, provider } = choice.signedIn;
  const session = (): Node | string => (user.email ? ltr(user.email) : s.signedInWith(provider === "apple" ? s.appleName : provider === "google" ? s.googleName : ""));
  return [
    h("h2", { id: "choice-heading", tabindex: -1 }, s.chooseAccountTitle),
    h("p", {}, `${s.chooseAccountOffer} `, ltr(choice.pass.email), "."),
    h("p", {}, `${s.chooseAccountSession} `, session(), "."),
    h(
      "button",
      { type: "button", id: "choose-pass", class: "btn choice", onclick: () => void gate.choose("pass") },
      h("span", {}, `${s.continueWithOffer.before} `, ltr(choice.pass.email), ` ${s.continueWithOffer.after}`),
    ),
    h("button", { type: "button", id: "choose-session", class: "btn secondary choice", onclick: () => void gate.choose("session") }, h("span", {}, `${s.staySignedIn} `, session())),
  ];
}

export function loadingStep(text: string): Node[] {
  return [h("div", { class: "spinner", "aria-hidden": "true" }), h("p", { class: "center", role: "status", id: "loading-status", tabindex: -1 }, text)];
}

/// "Account: name@example.com", plain text at the top of the card.
export function accountLine(signedIn: SignedIn, s: Strings): Node {
  const user = signedIn.user;
  const provider = signedIn.provider === "apple" ? s.appleName : signedIn.provider === "google" ? s.googleName : "";
  return h("p", { class: "account" }, user.email ? h("span", {}, `${s.signedInAs} `, ltr(user.email)) : s.signedInWith(provider));
}

/// "You're continuing as name@example.com", in the account line's place while buying with a pass.
export function passLine(pass: CheckoutPass, s: Strings): Node {
  return h("p", { class: "account" }, `${s.continuingAs} `, ltr(pass.email));
}

/// "Not you? Sign out", or with a pass "Sign in with another account", at the bottom of the card after the content.
export function signOutButton(s: Strings, options: { busy: boolean; pass: boolean; onSignOut: () => void }): Node {
  return h(
    "p",
    { class: "sign-out" },
    h(
      "button",
      {
        type: "button",
        id: "sign-out",
        class: "link-button",
        "aria-disabled": options.busy ? "true" : undefined,
        onclick: () => {
          if (!options.busy) options.onSignOut();
        },
      },
      options.pass ? s.notYouSignIn : s.notYou,
    ),
  );
}

// ---------------------------------------------------------------------------
// Small pieces

/// A coloured notice that pairs its colour with an icon and its own words; a warning or an error
/// also starts with a hidden "Attention", so its tone is spoken and not only seen.
export function notice(tone: "info" | "warn" | "danger", s: Strings, ...content: (Node | null)[]): HTMLElement {
  const [first, ...rest] = content.filter((node): node is Node => node !== null);
  if (tone !== "info" && first instanceof HTMLElement) first.prepend(h("span", { class: "sr-only" }, `${s.attention} `));
  return h(
    "div",
    { class: `notice ${tone}` },
    h("span", { class: "notice-icon", "aria-hidden": "true" }, tone === "info" ? "i" : "!"),
    h("div", { class: "notice-body" }, ...(first ? [first] : []), ...rest),
  );
}

export function externalLink(href: string, text: string, s: Strings, className?: string): Node {
  return h("a", { href, target: "_blank", rel: "noopener noreferrer", class: className }, text, h("span", { class: "sr-only" }, ` ${s.opensInNewTab}`));
}

/// The sentence accepting the terms, its own line under a pay or confirm note. The link opens a
/// new tab, so a card form being filled in keeps its details, and is a full-height target.
export function termsLine(s: Strings, lang: Lang): HTMLElement {
  const sentence = termsSentence(s);
  return h("span", { class: "terms-line" }, sentence.before, externalLink(termsHref(lang), sentence.link, s, "terms-link"), sentence.after);
}

/// The store's own page for its subscriptions, for whichever account is signed in to the store;
/// an action the buyer is told to take, so a full-height target, never a line of text.
export function storeManageLink(store: StorePlatform, s: Strings, lang: Lang, className = "action-link"): Node {
  return externalLink(STORE_SUBSCRIPTION_LINKS[store], s.manageInStore(storeWords(store, s, lang)), s, className);
}

// ---------------------------------------------------------------------------
// Regions

/// Parts of a view rebuilt in place, so the rest of the page, the Payment Element's frame above
/// all, is never detached: a detached frame reloads and loses what was typed in it.
export class Regions {
  private builders = new Map<string, () => (Node | null)[]>();

  /// A container whose content `build` makes, now and on every `update`.
  create(id: string, build: () => (Node | null)[], attrs: Record<string, string | undefined> = {}): HTMLElement {
    this.builders.set(id, build);
    return h("div", { id, ...attrs }, ...build());
  }

  /// Rebuilds the named regions, giving focus back to the element that had it when it still exists.
  update(...ids: string[]): void {
    const active = document.activeElement as HTMLElement | null;
    const activeId = active?.id ?? "";
    for (const id of ids) {
      const container = document.getElementById(id);
      const build = this.builders.get(id);
      if (!container || !build) continue;
      container.replaceChildren(...build().filter((node): node is Node => node !== null));
    }
    if (activeId && document.activeElement !== active) document.getElementById(activeId)?.focus();
  }

  clear(): void {
    this.builders.clear();
  }
}

export function compact(nodes: (Node | null | false | undefined)[]): Node[] {
  return nodes.filter((node): node is Node => Boolean(node));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
