const PRIVATE_APPS = [
  /^com\.apple\.(keychainaccess|loginwindow|securityagent|systemuiserver\.passwords|passwords)$/i,
  /^com\.apple\.(coreservices\.uiagent|localauthentication)/i,
  /1password|bitwarden|keepass|lastpass|dashlane|enpass|protonpass|keeper/i,
  /^(logonui|lockapp|credentialuibroker|consent|securityhealthsystray)(\.exe)?$/i,
  /^(gcr-prompter|gnome-keyring|seahorse|polkit|kwalletmanager|pinentry)/i,
];
const PRIVATE_TITLE = /\b(private browsing|private window|incognito|inprivate)\b/i;

const FIREFOX_PRIVATE = [
  "التصفح الخاص",
  "privater modus",
  "navegación privada",
  "navigation privée",
  "גלישה פרטית",
  "meramban privat",
  "penjelajahan pribadi",
  "navigazione anonima",
  "プライベートブラウジング",
  "사생활 보호 모드",
  "privénavigatie",
  "tryb prywatny",
  "navegação privativa",
  "приватный просмотр",
  "การเรียกดูแบบส่วนตัว",
  "การท่องเว็บแบบส่วนตัว",
  "gizli gezinti",
  "приватний перегляд",
  "duyệt web riêng tư",
  "隐私浏览",
  "隱私瀏覽",
];
const CHROMIUM_PRIVATE = [
  "التصفح المتخفي",
  "anonym",
  "incógnito",
  "גלישה בסתר",
  "गुप्त",
  "samaran",
  "シークレット モード",
  "시크릿 모드",
  "modo anônimo",
  "инкогнито",
  "โหมดไม่ระบุตัวตน",
  "gizli mod",
  "анонімний перегляд",
  "ẩn danh",
  "无痕",
  "無痕模式",
];
const LOCALIZED_PRIVATE_TITLE = new RegExp(
  `${FIREFOX_PRIVATE.join("|")}|[(（](?:${CHROMIUM_PRIVATE.join("|")})[)）]`,
  "i",
);

export function isPrivateSurface(window: { appId: string; title?: string }): boolean {
  const title = (window.title ?? "").normalize("NFC");
  return (
    !window.appId.trim() ||
    PRIVATE_APPS.some((pattern) => pattern.test(window.appId)) ||
    PRIVATE_TITLE.test(title) ||
    LOCALIZED_PRIVATE_TITLE.test(title)
  );
}
