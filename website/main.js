const localeButtons = [...document.querySelectorAll("[data-locale]")];
const localeCache = new Map();
const defaultLocale = "en";
const localeDirectory = new URL("./locales/", import.meta.url);
const feedbackRibbon = document.querySelector(".feedback-ribbon");
const feedbackPopover = document.querySelector("#feedback-popover");
const demoPlayer = document.querySelector(".demo-video iframe");

const demoCover = document.querySelector(".demo-cover");
const demoImage = demoCover.querySelector("img");
demoCover.addEventListener("click", () => {
  demoPlayer.src = demoPlayer.dataset.src;
  demoCover.hidden = true;
  demoPlayer.hidden = false;
  demoPlayer.focus();
});

let currentMessages;
let requestedLocale;
const copyButtons = document.querySelectorAll(".copy-command");
for (const button of copyButtons) {
  let reset;
  button.addEventListener("click", async () => {
    const code = button.closest(".terminal").querySelector("code");
    const commands = code.textContent.split("\n").filter(line => line.startsWith("$ ")).map(line => line.slice(2));
    try {
      await navigator.clipboard.writeText(commands.join("\n"));
      button.textContent = currentMessages.deploy.copied;
    } catch {
      button.textContent = currentMessages.deploy.failed;
    }
    clearTimeout(reset);
    reset = setTimeout(() => { button.textContent = currentMessages.deploy.copy; }, 2000);
  });
}

const comparisonTable = document.querySelector("#writing-comparison");
const comparisonSwitcher = document.querySelector(".comparison-switcher");
if (comparisonTable && comparisonSwitcher) {
  const environmentKeys = ["capability", "texlite", "overleafHosted", "overleafCe", "texlyre", "texbrain", "prism"];
  const comparisonButtons = [...comparisonSwitcher.querySelectorAll("[data-compare]")];
  const rows = [...comparisonTable.rows];
  const selectEnvironment = (key) => {
    if (!environmentKeys.slice(2).includes(key)) return;
    for (const row of rows) {
      [...row.cells].forEach((cell, index) => {
        cell.hidden = index > 1 && environmentKeys[index] !== key;
      });
    }
    comparisonButtons.forEach((button) => button.setAttribute("aria-pressed", String(button.dataset.compare === key)));
  };
  comparisonTable.classList.add("comparison-focused");
  selectEnvironment("overleafHosted");
  comparisonSwitcher.hidden = false;
  document.querySelector(".comparison-footnote")?.removeAttribute("hidden");
  comparisonButtons.forEach((button) => button.addEventListener("click", () => selectEnvironment(button.dataset.compare)));
}

if (feedbackRibbon && feedbackPopover) {
  const closePopover = () => {
    feedbackPopover.classList.remove("is-open");
    feedbackRibbon.setAttribute("aria-expanded", "false");
  };

  const togglePopover = () => {
    const willOpen = !feedbackPopover.classList.contains("is-open");
    feedbackPopover.classList.toggle("is-open", willOpen);
    feedbackRibbon.setAttribute("aria-expanded", String(willOpen));
  };

  feedbackRibbon.addEventListener("click", (event) => {
    event.stopPropagation();
    togglePopover();
  });
  feedbackPopover.querySelector(".feedback-close")?.addEventListener("click", () => {
    closePopover();
    feedbackRibbon.focus();
  });

  feedbackPopover.querySelectorAll("a").forEach((link) => {
    link.addEventListener("click", () => {
      closePopover();
    });
  });

  document.addEventListener("click", (event) => {
    if (!feedbackPopover.contains(event.target) && !feedbackRibbon.contains(event.target)) {
      closePopover();
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && feedbackPopover.classList.contains("is-open")) {
      closePopover();
      feedbackRibbon.focus();
    }
  });
}

function readStoredLocale() {
  try {
    return window.localStorage.getItem("texlite-site-locale");
  } catch {
    return null;
  }
}

function storeLocale(locale) {
  try {
    window.localStorage.setItem("texlite-site-locale", locale);
  } catch {
    // Private browsing and file:// pages may not expose localStorage.
  }
}

function valueAt(messages, key) {
  return key.split(".").reduce((value, part) => value && value[part], messages);
}

async function loadLocale(locale) {
  if (!localeCache.has(locale)) {
    const response = await fetch(new URL(`${locale}.json`, localeDirectory), { cache: "no-cache" });
    if (!response.ok) throw new Error(`Unable to load locale ${locale}`);
    localeCache.set(locale, await response.json());
  }
  if (requestedLocale !== locale) return;
  const messages = localeCache.get(locale);
  currentMessages = messages;
  demoImage.src = new URL(`./workspace-${locale}.webp`, import.meta.url);
  for (const button of copyButtons) button.hidden = !navigator.clipboard?.writeText;
  document.documentElement.lang = locale === "zh" ? "zh-CN" : "en";
  document.title = valueAt(messages, "meta.title") ?? "TexLite";
  feedbackRibbon.title = messages.feedback.ribbon;
  feedbackPopover?.querySelector(".feedback-close")?.setAttribute("aria-label", messages.feedback.close);
  if (messages.demo?.playerTitle) demoPlayer?.setAttribute("title", messages.demo.playerTitle);
  for (const element of document.querySelectorAll("[data-i18n]")) {
    const value = valueAt(messages, element.dataset.i18n ?? "");
    if (typeof value === "string") element.textContent = value;
  }

  localeButtons.forEach((button) => {
    const active = button.dataset.locale === locale;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

async function selectLocale(locale, remember = false) {
  if (locale !== "zh" && locale !== "en") return;
  requestedLocale = locale;
  localeButtons.forEach((button) => {
    button.toggleAttribute("aria-busy", button.dataset.locale === locale);
  });
  try {
    await loadLocale(locale);
    if (remember && requestedLocale === locale) storeLocale(locale);
  } catch (error) {
    console.error(error);
    if (!currentMessages) demoImage.src = new URL("./workspace-en.webp", import.meta.url);
  } finally {
    if (requestedLocale === locale) localeButtons.forEach((button) => button.removeAttribute("aria-busy"));
  }
}

function detectLocale() {
  const stored = readStoredLocale();
  if (stored === "zh" || stored === "en") return stored;
  const isZh = /^zh\b/i.test(navigator.languages?.[0] || navigator.language);
  return isZh ? "zh" : defaultLocale;
}

localeButtons.forEach((button) => button.addEventListener("click", () => void selectLocale(button.dataset.locale, true)));
void selectLocale(detectLocale());
