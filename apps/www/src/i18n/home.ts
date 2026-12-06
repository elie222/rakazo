import type { RosterBot } from "../demo";
import { SITE_DESCRIPTION } from "../site";
import { CLAUDE_CHATGPT_SUBSCRIPTION_FAQ } from "../subscription-faq";
import type { Locale } from "./locales";

export const HOME_MODEL_PROVIDERS = [
  "Claude",
  "ChatGPT",
  "OpenRouter",
  "Grok",
  "Ollama",
  "LM Studio",
];

export const HOME_CHANNELS = [
  { id: "slack", name: "Slack", selfHosted: false, docsAnchor: "slack" },
  { id: "teams", name: "Microsoft Teams", selfHosted: false, docsAnchor: "microsoft-teams" },
  { id: "imessage", name: "iMessage & SMS", selfHosted: true, docsAnchor: "imessage-and-sms" },
  { id: "whatsapp", name: "WhatsApp", selfHosted: true, docsAnchor: "whatsapp" },
  { id: "telegram", name: "Telegram", selfHosted: false, docsAnchor: "telegram" },
] as const;

export const HOME_FEATURE_KINDS = [
  "triggers",
  "computer",
  "call",
  "memory",
  "teach",
  "apps",
] as const;
export type HomeFeatureKind = (typeof HOME_FEATURE_KINDS)[number];

export type HomeCopy = {
  title: string;
  description: string;
  ogImageAlt: string;
  availableLanguage: string;
  skipToContent: string;
  nav: {
    home: string;
    primary: string;
    menu: string;
    docs: string;
    integrations: string;
    pricing: string;
    github: string;
    getStarted: string;
    openInNewTab: string;
    copyWordmark: string;
    brandKit: string;
  };
  hero: {
    eyebrow: string;
    heading: string;
    lead: string;
    getStarted: string;
    download: Record<"mac" | "windows" | "linux" | "ios" | "android", string>;
    viewOnGithub: string;
    setupWithAgent: string;
    copiedForAgent: string;
    copyFailed: string;
    usedBy: string;
  };
  selfHost: {
    heading: string;
    copy: string;
    worksWith: string;
    mock: { weekdays: string; approval: string; approve: string; deny: string };
    features: Array<{ title: string; body: string }>;
  };
  platforms: {
    heading: string;
    web: string;
    desktop: string;
    mobile: string;
  };
  roster: {
    heading: string;
    copy: string;
    bots: RosterBot[];
  };
  channels: {
    heading: string;
    copy: string;
    mock: { ask: string; reply: string };
  };
  features: {
    heading: string;
    items: Record<HomeFeatureKind, { title: string; body: string }>;
    mock: {
      calling: string;
      memory: string;
      memoryNotes: [string, string];
      triggers: [string, string, string];
      recording: string;
      skillSaved: string;
      signedIn: string;
    };
  };
  security: {
    heading: string;
    items: Array<{ title: string; body: string }>;
  };
  testimonials: {
    heading: string;
    pause: string;
    play: string;
    items: ReadonlyArray<{ quote: string; attribution: string }>;
  };
  faq: {
    heading: string;
    items: Array<{ question: string; answer: string }>;
  };
  openSource: {
    heading: string;
    copy: string;
    starOnGithub: string;
    readTheDocs: string;
    cloudTitle: string;
  };
  cta: {
    heading: string;
    copy: string;
    openSourceValue: string;
    selfHostValue: string;
    stats: Array<{ value: "stars" | "license" | "openSource" | "selfHost"; label: string }>;
  };
  footer: {
    navLabel: string;
    languagesLabel: string;
    links: {
      docs: string;
      product: string;
      changelog: string;
      submitPlugin: string;
      enterprise: string;
      alternatives: string;
      marketplaces: string;
      resources: string;
      sandboxes: string;
      integrationPlatforms: string;
      voiceProviders: string;
      costCalculator: string;
      all: string;
      about: string;
      brand: string;
      affiliates: string;
      support: string;
      privacy: string;
      terms: string;
      company: string;
      blog: string;
      download: string;
    };
  };
};

const EN_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "Research prospects and draft follow-ups.",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "Sort email and draft replies.",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "Review applications and shortlist candidates.",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "Match receipts to payments.",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "Make code changes on your computer.",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "Prepare replies and track renewals.",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "Review ad spend and report changes.",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "Prepare briefings and coordinate your bots.",
  },
];

const DE_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "Recherchiert Kunden und entwirft Follow-ups.",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "Sortiert E-Mails und entwirft Antworten.",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "Prüft Bewerbungen und wählt Kandidaten aus.",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "Ordnet Belege den Zahlungen zu.",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "Ändert Code auf deinem Computer.",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "Bereitet Antworten vor und verfolgt Vertragsverlängerungen.",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "Prüft Werbeausgaben und meldet Änderungen.",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "Erstellt Briefings und koordiniert deine Bots.",
  },
];

const KO_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "잠재 고객을 조사하고 후속 메일을 작성합니다.",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "메일을 분류하고 답장 초안을 씁니다.",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "지원서를 검토하고 후보를 추립니다.",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "영수증과 결제 내역을 맞춥니다.",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "내 컴퓨터에서 코드를 수정합니다.",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "답변을 준비하고 계약 갱신을 챙깁니다.",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "광고 지출을 검토하고 변화를 보고합니다.",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "브리핑을 준비하고 봇을 조율합니다.",
  },
];

const ZH_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "调研客户，起草跟进邮件。",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "整理邮件，起草回复。",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "审核简历，筛选候选人。",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "核对收据与付款。",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "在你的电脑上修改代码。",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "准备回复，跟进续约。",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "检查广告支出，汇报变化。",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "准备简报，协调 Bot。",
  },
];

const JA_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "見込み客を調べて、フォローアップを下書きします。",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "メールを仕分けて、返信を下書きします。",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "応募書類を確認して、候補者を絞り込みます。",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "領収書と支払いを照合します。",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "あなたのコンピューターでコードを変更します。",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "返信を準備して、契約更新を管理します。",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "広告費を確認して、変化を報告します。",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "ブリーフィングを準備して、ボットたちを取りまとめます。",
  },
];

const ES_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "Investiga prospectos y redacta seguimientos.",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "Ordena el correo y redacta respuestas.",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "Revisa solicitudes y preselecciona candidatos.",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "Concilia recibos con pagos.",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "Hace cambios en el código en tu computadora.",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "Prepara respuestas y sigue las renovaciones.",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "Revisa el gasto en anuncios e informa de los cambios.",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "Prepara resúmenes y coordina a tus bots.",
  },
];

const FR_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "Recherche des prospects et rédige des relances.",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "Trie les e-mails et rédige des réponses.",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "Examine les candidatures et présélectionne les candidats.",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "Rapproche les reçus des paiements.",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "Modifie le code sur votre ordinateur.",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "Prépare des réponses et suit les renouvellements.",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "Analyse les dépenses publicitaires et signale les changements.",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "Prépare des briefings et coordonne vos bots.",
  },
];

const PT_BR_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "Pesquisa prospects e escreve follow-ups.",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "Organiza e-mails e escreve respostas.",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "Analisa candidaturas e pré-seleciona candidatos.",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "Concilia recibos com pagamentos.",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "Faz alterações no código no seu computador.",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "Prepara respostas e acompanha renovações.",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "Analisa gastos com anúncios e relata mudanças.",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "Prepara resumos e coordena seus bots.",
  },
];

const NL_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "Onderzoekt prospects en schrijft follow-ups.",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "Sorteert e-mail en schrijft conceptantwoorden.",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "Beoordeelt sollicitaties en maakt een shortlist.",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "Koppelt bonnetjes aan betalingen.",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "Past code aan op je computer.",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "Bereidt antwoorden voor en volgt verlengingen.",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "Controleert advertentie-uitgaven en meldt wijzigingen.",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "Maakt briefings en coördineert je bots.",
  },
];

const RU_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "Изучает потенциальных клиентов и готовит повторные письма.",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "Сортирует почту и готовит черновики ответов.",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "Разбирает отклики и отбирает кандидатов.",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "Сопоставляет чеки с платежами.",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "Вносит изменения в код на вашем компьютере.",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "Готовит ответы и следит за продлениями.",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "Проверяет рекламные расходы и сообщает об изменениях.",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "Готовит сводки и координирует ваших ботов.",
  },
];

const TR_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "Potansiyel müşterileri araştırır ve takip e-postaları hazırlar.",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "E-postaları düzenler ve yanıt taslakları hazırlar.",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "Başvuruları inceler ve adayları kısa listeye alır.",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "Fişleri ödemelerle eşleştirir.",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "Bilgisayarınızda kod değişiklikleri yapar.",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "Yanıtları hazırlar ve yenilemeleri takip eder.",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "Reklam harcamalarını inceler ve değişiklikleri raporlar.",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "Brifingler hazırlar ve botlarınızı koordine eder.",
  },
];

const HE_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "חוקר לקוחות פוטנציאליים ומנסח הודעות המשך.",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "ממיין אימיילים ומנסח תשובות.",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "בודק מועמדויות ובוחר מועמדים לשלב הבא.",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "מתאים קבלות לתשלומים.",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "מבצע שינויים בקוד במחשב שלך.",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "מכין תשובות ועוקב אחרי חידושי חוזים.",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "בודק הוצאות פרסום ומדווח על שינויים.",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "מכין תדריכים ומתאם את הבוטים שלך.",
  },
];

const HI_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "संभावित ग्राहकों पर रिसर्च करता है और फ़ॉलो-अप ड्राफ़्ट करता है।",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "ईमेल छांटता है और जवाब ड्राफ़्ट करता है।",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "आवेदनों की समीक्षा करता है और उम्मीदवारों को शॉर्टलिस्ट करता है।",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "रसीदों का भुगतानों से मिलान करता है।",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "आपके कंप्यूटर पर कोड में बदलाव करता है।",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "जवाब तैयार करता है और रिन्यूअल पर नज़र रखता है।",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "विज्ञापन खर्च की समीक्षा करता है और बदलावों की रिपोर्ट देता है।",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "ब्रीफ़िंग तैयार करता है और आपके बॉट्स के बीच तालमेल बिठाता है।",
  },
];

const ZH_TW_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "研究潛在客戶，草擬跟進信件。",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "整理郵件，草擬回覆。",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "審閱履歷，篩選候選人。",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "比對收據與付款。",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "在你的電腦上修改程式碼。",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "準備回覆，追蹤續約。",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "檢視廣告支出，回報變化。",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "準備簡報，協調你的機器人。",
  },
];

const PL_ROSTER: RosterBot[] = [
  {
    name: "Sales Outbound",
    color: "#F5A03C",
    slug: "rakazo/sales-outbound",
    desc: "Sprawdza potencjalnych klientów i przygotowuje kolejne wiadomości.",
  },
  {
    name: "Inbox Manager",
    color: "#6A6BF5",
    slug: "rakazo/inbox-manager",
    desc: "Porządkuje pocztę i przygotowuje odpowiedzi.",
  },
  {
    name: "Talent Scout",
    color: "#F2B820",
    slug: "rakazo/talent-scout",
    desc: "Przegląda zgłoszenia i wybiera kandydatów.",
  },
  {
    name: "Expense Manager",
    color: "#F2622A",
    slug: "rakazo/expense-manager",
    desc: "Dopasowuje rachunki do płatności.",
  },
  {
    name: "Coding Agent",
    color: "#D9508A",
    slug: "rakazo/coding-agent",
    desc: "Wprowadza zmiany w kodzie na Twoim komputerze.",
  },
  {
    name: "Account Manager",
    color: "#9B5CF6",
    slug: "rakazo/account-manager",
    desc: "Przygotowuje odpowiedzi i pilnuje odnowień umów.",
  },
  {
    name: "Paid Media",
    color: "#3EC5A8",
    slug: "rakazo/paid-media",
    desc: "Sprawdza wydatki na reklamy i raportuje zmiany.",
  },
  {
    name: "Chief of Staff",
    color: "#3BAA45",
    slug: "rakazo/chief-of-staff",
    desc: "Przygotowuje podsumowania i koordynuje pracę botów.",
  },
];

const TESTIMONIALS: HomeCopy["testimonials"]["items"] = [
  {
    quote:
      "landed here after a first experience with Grok Bot … then found this alternative, and i can confirm that your work rocks. it replaced totally grok bot for me. mobile app is very smooth too",
    attribution: "@dilog1114",
  },
  {
    quote:
      "Im a co-founder and cto, loving rakazo, we have it running against private on qwen 3.8 with strong hw/gpus - all private.",
    attribution: "@bc101101",
  },
  {
    quote:
      "I use it to find cheap servers and computer parts on ebay and all other marketplaces and send me everything he decided is a good deal.",
    attribution: "@michaelortnerit",
  },
  {
    quote:
      "Hermes is good but more complicated setup. Rakazo has better multi agent workflow and simpler to setup",
    attribution: "@notabot_92732",
  },
  {
    quote: "ive been using rakazo for 1 month in claude oauth no problems yet",
    attribution: "@hey_cabron",
  },
  {
    quote:
      "I set up the mobile app today with expo, first time using expo but was easy with rakazo walking me through",
    attribution: "@mithril0x",
  },
];

const HOME_COPY: Record<Locale, HomeCopy> = {
  pl: {
    title: "Rakazo | Otwarta alternatywa dla Grok Bot",
    description:
      "Rakazo to otwarta alternatywa dla Grok Bot. Daj każdemu botowi AI zadanie. Pracuje na własnym komputerze, pamięta, czego się nauczył, i działa na wybranym przez Ciebie modelu.",
    ogImageAlt: "Rakazo. Twój zespół AI na Twoim komputerze, z Twoimi kluczami i modelem.",
    availableLanguage: "Polish",
    skipToContent: "Przejdź do treści",
    nav: {
      home: "Strona główna Rakazo",
      primary: "Nawigacja główna",
      menu: "Menu",
      docs: "Dokumentacja",
      integrations: "Integracje",
      pricing: "Cennik",
      github: "GitHub",
      getStarted: "Zacznij",
      openInNewTab: "Otwórz w nowej karcie",
      copyWordmark: "Kopiuj logotyp jako SVG",
      brandKit: "Materiały marki",
    },
    hero: {
      eyebrow: "Otwarty kod źródłowy",
      heading: "Otwarta alternatywa dla Grok Bot pod Twoją kontrolą",
      lead: "Twój zespół botów AI. Pracują na własnych komputerach, uczą się, jak pracujesz, i działają dalej, gdy Cię nie ma.",
      getStarted: "Zacznij",
      download: {
        mac: "Pobierz na macOS",
        windows: "Pobierz na Windows",
        linux: "Pobierz na Linux",
        ios: "Pobierz na iOS",
        android: "Pobierz na Androida",
      },
      viewOnGithub: "Zobacz na GitHubie",
      setupWithAgent: "Skonfiguruj ze swoim agentem",
      copiedForAgent: "Skopiowano dla agenta",
      copyFailed: "Nie udało się skopiować. Spróbuj ponownie.",
      usedBy: "Dołącz do ponad 13 000 profesjonalistów, w tym osób z:",
    },
    selfHost: {
      heading: "Na własnym serwerze",
      copy: "Uruchom Rakazo na swoim komputerze i wybierz modele dla swoich botów.",
      worksWith: "Współpracuje z",
      mock: {
        weekdays: "W dni robocze o 9:00",
        approval: "Wymaga zatwierdzenia",
        approve: "Zatwierdź",
        deny: "Odrzuć",
      },
      features: [
        { title: "Twój model", body: "Wybierz inny model dla każdego bota." },
        {
          title: "Praca według harmonogramu",
          body: "Działa także wtedy, gdy Twój komputer jest wyłączony.",
        },
        { title: "Ty ustalasz granice", body: "Zdecyduj, które działania wymagają Twojej zgody." },
      ],
    },
    platforms: {
      heading: "Gdziekolwiek jesteś",
      web: "Przeglądarka",
      desktop: "Komputer",
      mobile: "Telefon",
    },
    roster: {
      heading: "Przydziel każdemu botowi zadanie",
      copy: "Zacznij od szablonu i dostosuj go do siebie.",
      bots: PL_ROSTER,
    },
    channels: {
      heading: "Pisz do nich z dowolnego miejsca",
      copy: "Wspomnij bota na Slacku lub napisz do niego w Teams, jak do każdego członka zespołu. Zadaj pytanie albo zleć mu pracę.",
      mock: {
        ask: "do kogo trzeba się dziś odezwać?",
        reply: "Trzech potencjalnych klientów nie odpowiedziało w tym tygodniu. Szkice są w wątku.",
      },
    },
    features: {
      heading: "Rozmowa i działanie",
      items: {
        triggers: {
          title: "Boty przejmują inicjatywę",
          body: "Startują według harmonogramu lub gdy coś się zmieni, przekazują sobie zadania i odzywają się, gdy Cię potrzebują.",
        },
        computer: {
          title: "Każdy bot ma komputer",
          body: "Zaloguj go raz, a będzie korzystał z Twoich stron tak jak Ty.",
        },
        call: {
          title: "Zaproś bota na spotkanie",
          body: "Dołącza do Zoom, Google Meet lub Teams i zapisuje transkrypcję. Zapytaj go, co ustalono.",
        },
        memory: {
          title: "Boty z czasem są coraz mądrzejsze",
          body: "Pamiętają, czego się nauczyły, i dzielą się tym z zespołem.",
        },
        teach: {
          title: "Pokaż botowi, jak to zrobić",
          body: "Wykonaj zadanie raz na jego komputerze, a zapisze kroki jako umiejętność.",
        },
        apps: {
          title: "Pracuje w Twoich aplikacjach",
          body: "Połącz Gmail, GitHub, Notion i dowolny serwer MCP.",
        },
      },
      mock: {
        calling: "Dzwonienie…",
        memory: "Pamięć",
        memoryNotes: ["Preferuje krótkie odpowiedzi", "Acme odnawia umowę w marcu"],
        triggers: ["W dni robocze o 9:00", "Nowe zgłoszenie na GitHubie", "Webhook"],
        recording: "Nagrywanie",
        skillSaved: "Zapisano jako umiejętność",
        signedIn: "Zalogowano",
      },
    },
    security: {
      heading: "Masz wszystko pod kontrolą",
      items: [
        {
          title: "Własna przeglądarka",
          body: "Boty pracują we własnej przeglądarce na osobnym komputerze i pytają, zanim użyją Twojego.",
        },
        {
          title: "Hasła pozostają ukryte",
          body: "Zapisane hasła i numery kart są wpisywane bez pokazywania ich AI.",
        },
        {
          title: "Zatwierdzasz to, co ważne",
          body: "Wybierz, które działania czekają na Twoją zgodę, np. wysłanie e-maila lub płatność.",
        },
      ],
    },
    testimonials: {
      heading: "Opinie użytkowników",
      pause: "Wstrzymaj",
      play: "Odtwórz",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "Pytania i odpowiedzi",
      items: [
        {
          question: "Czy mogę używać subskrypcji Claude Pro/Max lub ChatGPT Plus/Pro?",
          answer:
            "Tak. W ustawieniach modeli Rakazo zaloguj się planem Claude Pro lub Max albo odpowiednim planem ChatGPT. Możesz też połączyć klucz API. Szczegóły opisano na stronie Model subscriptions w dokumentacji.",
        },
        {
          question: "Czy mogę uruchomić model lokalnie?",
          answer:
            "Tak. Połącz bota z lokalnym serwerem zgodnym z OpenAI, np. Ollama lub LM Studio. Każdy bot może korzystać z innego modelu.",
        },
        {
          question: "Co obejmuje plan w chmurze?",
          answer:
            "Komputer w chmurze i miesięczny limit godzin pracy, który rośnie wraz z planem. Jednocześnie może działać do 5 komputerów. Nie ma opłat za przekroczenie limitu.",
        },
      ],
    },
    openSource: {
      heading: "Otwarty kod źródłowy",
      copy: "Licencja Apache-2.0, bezpłatna także do użytku komercyjnego. Uruchom Rakazo i dostosuj kod do swoich potrzeb.",
      starOnGithub: "Dodaj gwiazdkę na GitHubie",
      readTheDocs: "Przeczytaj dokumentację",
      cloudTitle: "Chmura",
    },
    cta: {
      heading: "Poznaj swojego pierwszego bota",
      copy: "Powierz mu kolejne zadanie.",
      openSourceValue: "Otwarty kod",
      selfHostValue: "Własny serwer",
      stats: [
        { value: "stars", label: "Gwiazdki na GitHubie" },
        { value: "license", label: "Licencja" },
        { value: "openSource", label: "Wszystkie funkcje za darmo" },
        { value: "selfHost", label: "Twój komputer" },
      ],
    },
    footer: {
      navLabel: "Stopka",
      languagesLabel: "Język",
      links: {
        docs: "Dokumentacja",
        product: "Produkt",
        changelog: "Historia zmian",
        submitPlugin: "Zgłoś wtyczkę",
        enterprise: "Dla firm",
        alternatives: "Alternatywy",
        marketplaces: "Platformy zakupowe",
        resources: "Zasoby",
        sandboxes: "Piaskownice",
        integrationPlatforms: "Platformy integracyjne",
        voiceProviders: "Dostawcy głosu",
        costCalculator: "Kalkulator kosztów agenta AI",
        all: "Wszystkie",
        about: "O nas",
        brand: "Marka",
        affiliates: "Program partnerski",
        support: "Pomoc",
        privacy: "Prywatność",
        terms: "Regulamin",
        company: "Firma",
        blog: "Blog",
        download: "Pobierz",
      },
    },
  },
  en: {
    title: "Rakazo | Open source Grok Bot alternative",
    description: SITE_DESCRIPTION,
    ogImageAlt: "Rakazo. AI teammates you actually own. Your keys, your model, your machine.",
    availableLanguage: "English",
    skipToContent: "Skip to content",
    nav: {
      home: "Rakazo home",
      primary: "Primary",
      menu: "Menu",
      docs: "Docs",
      integrations: "Integrations",
      pricing: "Pricing",
      github: "GitHub",
      getStarted: "Get started",
      openInNewTab: "Open in new tab",
      copyWordmark: "Copy wordmark as SVG",
      brandKit: "Brand kit",
    },
    hero: {
      eyebrow: "Open source",
      heading: "The open source Grok Bot alternative you actually own",
      lead: "Your team of AI bots. They work on their own computers, learn how you work, and keep going while you're away.",
      getStarted: "Get started",
      download: {
        mac: "Download for macOS",
        windows: "Download for Windows",
        linux: "Download for Linux",
        ios: "Download for iOS",
        android: "Download for Android",
      },
      viewOnGithub: "View on GitHub",
      setupWithAgent: "Set up with your agent",
      copiedForAgent: "Copied for your agent",
      copyFailed: "Copy failed. Try again.",
      usedBy: "Join 13,000+ professionals, including people at:",
    },
    selfHost: {
      heading: "Self-hosted",
      copy: "Run Rakazo on your own computer or server, with any model.",
      worksWith: "Works with",
      mock: {
        weekdays: "Weekdays at 9:00",
        approval: "Approval required",
        approve: "Approve",
        deny: "Deny",
      },
      features: [
        { title: "Your model", body: "Choose a different model for each bot." },
        { title: "Work on a schedule", body: "Keeps working while your computer is off." },
        { title: "You set the limits", body: "Decide which actions need your approval." },
      ],
    },
    platforms: {
      heading: "Wherever you are",
      web: "Web",
      desktop: "Desktop",
      mobile: "Mobile",
    },
    roster: {
      heading: "Give each bot a job",
      copy: "Start with a template. Make it yours.",
      bots: EN_ROSTER,
    },
    channels: {
      heading: "Message them anywhere",
      copy: "Mention a bot in Slack or message it in Teams, like any teammate. Ask it questions or hand it work.",
      mock: {
        ask: "who needs a follow-up today?",
        reply: "Three leads went quiet this week. Drafts are in the thread.",
      },
    },
    features: {
      heading: "More than chat",
      items: {
        triggers: {
          title: "Bots take initiative",
          body: "They start on a schedule or when something changes, hand work to each other, and check in when they need you.",
        },
        computer: {
          title: "Every bot has a computer",
          body: "Sign it in once and it uses your sites the way you would.",
        },
        call: {
          title: "Invite a bot to your meetings",
          body: "It joins Zoom, Google Meet or Teams and keeps a transcript. Ask it what was decided.",
        },
        memory: {
          title: "Bots get smarter over time",
          body: "They remember what they learn and share it with the team.",
        },
        teach: {
          title: "Show a bot how it's done",
          body: "Do a task once on its computer and it saves the steps as a skill.",
        },
        apps: {
          title: "Works in your apps",
          body: "Connect Gmail, GitHub, Notion, and any MCP server.",
        },
      },
      mock: {
        calling: "Calling…",
        memory: "Memory",
        memoryNotes: ["Prefers short replies", "Acme renews in March"],
        triggers: ["Weekdays at 9:00", "New GitHub issue", "Webhook"],
        recording: "Recording",
        skillSaved: "Saved as a skill",
        signedIn: "Signed in",
      },
    },
    security: {
      heading: "You stay in control",
      items: [
        {
          title: "Its own browser",
          body: "Bots work in their own browser on a separate computer, and ask before using yours.",
        },
        {
          title: "Passwords stay hidden",
          body: "Saved passwords and card numbers are typed in without being shown to the AI.",
        },
        {
          title: "You approve what matters",
          body: "Choose which actions wait for your OK, like sending an email or paying.",
        },
      ],
    },
    testimonials: {
      heading: "People love it",
      pause: "Pause",
      play: "Play",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "FAQ",
      items: [
        CLAUDE_CHATGPT_SUBSCRIPTION_FAQ,
        {
          question: "Can I run a local model?",
          answer:
            "Yes. Point a bot at a local OpenAI-compatible server such as Ollama or LM Studio. Each bot can use a different model.",
        },
        {
          question: "What does the hosted plan include?",
          answer:
            "A cloud computer and a monthly allowance of computer hours that grows with your plan, with up to 5 computers running at once. There are no overage charges.",
        },
      ],
    },
    openSource: {
      heading: "Open source",
      copy: "Apache-2.0, free for commercial use. Run it, change it, make it yours.",
      starOnGithub: "Star on GitHub",
      readTheDocs: "Read the docs",
      cloudTitle: "Cloud",
    },
    cta: {
      heading: "Meet your first bot",
      copy: "Hand over your next task.",
      openSourceValue: "Open source",
      selfHostValue: "Self-host",
      stats: [
        { value: "stars", label: "GitHub stars" },
        { value: "license", label: "License" },
        { value: "openSource", label: "Every feature, free" },
        { value: "selfHost", label: "Your machine" },
      ],
    },
    footer: {
      navLabel: "Footer",
      languagesLabel: "Language",
      links: {
        docs: "Docs",
        product: "Product",
        changelog: "Changelog",
        submitPlugin: "Submit a plugin",
        enterprise: "Enterprise",
        alternatives: "Alternatives",
        marketplaces: "Marketplaces",
        resources: "Resources",
        sandboxes: "Sandboxes",
        integrationPlatforms: "Integration platforms",
        voiceProviders: "Voice providers",
        costCalculator: "AI agent cost calculator",
        all: "All",
        about: "About",
        brand: "Brand",
        affiliates: "Affiliates",
        support: "Support",
        privacy: "Privacy",
        terms: "Terms",
        company: "Company",
        blog: "Blog",
        download: "Download",
      },
    },
  },
  de: {
    title: "Rakazo | Open-Source-Alternative zu Grok Bot",
    description:
      "Rakazo ist die Open-Source-Alternative zu Grok Bot. Gib jedem KI-Bot eine Aufgabe. Er arbeitet auf seinem eigenen Computer, merkt sich, was er lernt, und läuft mit dem Modell deiner Wahl.",
    ogImageAlt:
      "Rakazo. KI-Teamkollegen, die dir wirklich gehören. Deine Keys, dein Modell, deine Maschine.",
    availableLanguage: "German",
    skipToContent: "Zum Inhalt springen",
    nav: {
      home: "Rakazo-Startseite",
      primary: "Hauptnavigation",
      menu: "Menü",
      docs: "Docs",
      integrations: "Integrationen",
      pricing: "Preise",
      github: "GitHub",
      getStarted: "Loslegen",
      openInNewTab: "In neuem Tab öffnen",
      copyWordmark: "Schriftzug als SVG kopieren",
      brandKit: "Markenkit",
    },
    hero: {
      eyebrow: "Open Source",
      heading: "Die Open-Source-Alternative zu Grok Bot, die dir wirklich gehört",
      lead: "Dein Team aus KI-Bots. Sie arbeiten auf eigenen Computern, lernen, wie du arbeitest, und machen weiter, während du weg bist.",
      getStarted: "Loslegen",
      download: {
        mac: "Für macOS laden",
        windows: "Für Windows laden",
        linux: "Für Linux laden",
        ios: "Für iOS laden",
        android: "Für Android laden",
      },
      viewOnGithub: "Auf GitHub ansehen",
      setupWithAgent: "Mit deinem Agenten einrichten",
      copiedForAgent: "Für deinen Agenten kopiert",
      copyFailed: "Kopieren fehlgeschlagen. Erneut versuchen.",
      usedBy: "Schließ dich über 13.000 Profis an, darunter Leute von:",
    },
    selfHost: {
      heading: "Self-hosted",
      copy: "Betreibe Rakazo auf deinem eigenen Computer oder Server, mit jedem Modell.",
      worksWith: "Funktioniert mit",
      mock: {
        weekdays: "Mo–Fr um 9:00",
        approval: "Freigabe erforderlich",
        approve: "Genehmigen",
        deny: "Ablehnen",
      },
      features: [
        { title: "Dein Modell", body: "Wähle für jeden Bot ein anderes Modell." },
        {
          title: "Arbeitet nach Zeitplan",
          body: "Arbeitet weiter, auch wenn dein Computer aus ist.",
        },
        {
          title: "Du setzt die Grenzen",
          body: "Bestimme, welche Aktionen deine Freigabe brauchen.",
        },
      ],
    },
    platforms: {
      heading: "Überall, wo du bist",
      web: "Web",
      desktop: "Desktop",
      mobile: "Mobil",
    },
    roster: {
      heading: "Gib jedem Bot eine Aufgabe",
      copy: "Wähle eine Vorlage und passe sie an.",
      bots: DE_ROSTER,
    },
    channels: {
      heading: "Schreib ihnen überall",
      copy: "Erwähne einen Bot in Slack oder schreib ihm in Teams, wie jedem Teammitglied. Stell Fragen oder gib ihm Arbeit.",
      mock: {
        ask: "wer braucht heute ein Follow-up?",
        reply: "Drei Leads sind diese Woche still geworden. Die Entwürfe sind im Thread.",
      },
    },
    features: {
      heading: "Mehr als Chat",
      items: {
        triggers: {
          title: "Bots ergreifen die Initiative",
          body: "Sie starten nach Zeitplan oder wenn sich etwas ändert, geben sich Arbeit ab und melden sich, wenn sie dich brauchen.",
        },
        computer: {
          title: "Jeder Bot hat einen Computer",
          body: "Melde ihn einmal an, und er nutzt deine Websites so wie du.",
        },
        call: {
          title: "Lade Bots in Meetings ein",
          body: "Er nimmt an Zoom, Google Meet oder Teams teil und erstellt ein Transkript. Frag ihn, was beschlossen wurde.",
        },
        memory: {
          title: "Bots werden mit der Zeit klüger",
          body: "Sie merken sich, was sie lernen, und teilen es mit dem Team.",
        },
        teach: {
          title: "Zeig einem Bot, wie es geht",
          body: "Erledige eine Aufgabe einmal auf seinem Computer. Er speichert die Schritte als Skill.",
        },
        apps: {
          title: "Arbeitet in deinen Apps",
          body: "Verbinde Gmail, GitHub, Notion und jeden MCP-Server.",
        },
      },
      mock: {
        calling: "Ruft an…",
        memory: "Gedächtnis",
        memoryNotes: ["Mag kurze Antworten", "Acme verlängert im März"],
        triggers: ["Mo–Fr um 9:00", "Neues GitHub-Issue", "Webhook"],
        recording: "Aufnahme",
        skillSaved: "Als Skill gespeichert",
        signedIn: "Angemeldet",
      },
    },
    security: {
      heading: "Du behältst die Kontrolle",
      items: [
        {
          title: "Eigener Browser",
          body: "Bots arbeiten in ihrem eigenen Browser auf einem separaten Computer und fragen, bevor sie deinen nutzen.",
        },
        {
          title: "Passwörter bleiben verborgen",
          body: "Gespeicherte Passwörter und Kartennummern werden eingetippt, ohne sie der KI zu zeigen.",
        },
        {
          title: "Du gibst Wichtiges frei",
          body: "Wähle, welche Aktionen auf dein OK warten, etwa eine E-Mail senden oder bezahlen.",
        },
      ],
    },
    testimonials: {
      heading: "Die Leute lieben es",
      pause: "Pause",
      play: "Weiter",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "FAQ",
      items: [
        {
          question: "Kann ich mein Claude Pro/Max- oder ChatGPT Plus/Pro-Abo nutzen?",
          answer:
            "Ja. Melde dich in den Modelleinstellungen von Rakazo mit deinem Claude Pro- oder Max-Plan oder einem passenden ChatGPT-Plan an. Du kannst auch einen API-Schlüssel verbinden. Details findest du unter Model subscriptions in der Dokumentation.",
        },
        {
          question: "Kann ich ein lokales Modell nutzen?",
          answer:
            "Ja. Richte einen Bot auf einen lokalen OpenAI-kompatiblen Server wie Ollama oder LM Studio. Jeder Bot kann ein anderes Modell nutzen.",
        },
        {
          question: "Was ist im gehosteten Plan enthalten?",
          answer:
            "Ein Cloud-Computer und ein monatliches Kontingent an Computerstunden, das mit deinem Tarif wächst, mit bis zu 5 gleichzeitig laufenden Computern. Es gibt keine Zusatzkosten.",
        },
      ],
    },
    openSource: {
      heading: "Open Source",
      copy: "Apache-2.0, auch kommerziell kostenlos nutzbar. Selbst betreiben, ändern und anpassen.",
      starOnGithub: "Auf GitHub mit Stern markieren",
      readTheDocs: "Docs lesen",
      cloudTitle: "Cloud",
    },
    cta: {
      heading: "Triff deinen ersten Bot",
      copy: "Gib deine nächste Aufgabe ab.",
      openSourceValue: "Open Source",
      selfHostValue: "Self-host",
      stats: [
        { value: "stars", label: "GitHub Stars" },
        { value: "license", label: "Lizenz" },
        { value: "openSource", label: "Alle Funktionen, kostenlos" },
        { value: "selfHost", label: "Deine Maschine" },
      ],
    },
    footer: {
      navLabel: "Fußzeile",
      languagesLabel: "Sprache",
      links: {
        docs: "Dokumentation",
        product: "Produkt",
        changelog: "Änderungsprotokoll",
        submitPlugin: "Plugin einreichen",
        enterprise: "Enterprise",
        alternatives: "Alternativen",
        marketplaces: "Marktplätze",
        resources: "Ressourcen",
        sandboxes: "Sandboxes",
        integrationPlatforms: "Integrationsplattformen",
        voiceProviders: "Sprachanbieter",
        costCalculator: "KI-Agent-Kostenrechner",
        all: "Alle",
        about: "Über uns",
        brand: "Marke",
        affiliates: "Partnerprogramm",
        support: "Support",
        privacy: "Datenschutz",
        terms: "AGB",
        company: "Unternehmen",
        blog: "Blog",
        download: "Download",
      },
    },
  },
  ko: {
    title: "Rakazo | 오픈소스 Grok Bot 대안",
    description:
      "Rakazo는 오픈소스 Grok Bot 대안입니다. AI 봇마다 일을 맡기세요. 봇은 자기 컴퓨터에서 일하고, 배운 것을 기억하며, 원하는 모델로 실행됩니다.",
    ogImageAlt: "Rakazo. 진짜로 내 것인 AI 팀원. 키, 모델, 머신, 모두 당신 것.",
    availableLanguage: "Korean",
    skipToContent: "본문으로 건너뛰기",
    nav: {
      home: "Rakazo 홈",
      primary: "주 메뉴",
      menu: "메뉴",
      docs: "Docs",
      integrations: "통합",
      pricing: "가격",
      github: "GitHub",
      getStarted: "시작하기",
      openInNewTab: "새 탭에서 열기",
      copyWordmark: "워드마크를 SVG로 복사",
      brandKit: "브랜드 키트",
    },
    hero: {
      eyebrow: "오픈 소스",
      heading: "진짜로 내 것인 오픈소스 Grok Bot 대안",
      lead: "내 AI 봇 팀. 봇은 각자의 컴퓨터에서 일하고, 내 일하는 방식을 배우며, 내가 자리를 비워도 계속 일합니다.",
      getStarted: "시작하기",
      download: {
        mac: "macOS용 다운로드",
        windows: "Windows용 다운로드",
        linux: "Linux용 다운로드",
        ios: "iOS용 다운로드",
        android: "Android용 다운로드",
      },
      viewOnGithub: "GitHub에서 보기",
      setupWithAgent: "에이전트로 설정하기",
      copiedForAgent: "에이전트용으로 복사됨",
      copyFailed: "복사 실패. 다시 시도하세요.",
      usedBy: "13,000명 이상의 전문가와 함께하세요. 다음 회사의 사람들도 사용합니다:",
    },
    selfHost: {
      heading: "셀프 호스트",
      copy: "내 컴퓨터나 서버에서 원하는 모델로 Rakazo를 실행하세요.",
      worksWith: "지원 모델·서비스",
      mock: { weekdays: "평일 9:00", approval: "승인 필요", approve: "승인", deny: "거부" },
      features: [
        { title: "원하는 모델", body: "봇마다 다른 모델을 선택하세요." },
        { title: "예약한 시간에 실행", body: "컴퓨터가 꺼져 있어도 계속 일합니다." },
        { title: "내가 정하는 권한", body: "승인이 필요한 작업을 정하세요." },
      ],
    },
    platforms: {
      heading: "어디서든",
      web: "웹",
      desktop: "데스크톱",
      mobile: "모바일",
    },
    roster: {
      heading: "봇마다 역할을 주세요",
      copy: "템플릿을 골라 내 일에 맞추세요.",
      bots: KO_ROSTER,
    },
    channels: {
      heading: "어디서든 메시지하세요",
      copy: "팀원에게 하듯 Slack에서 봇을 멘션하거나 Teams로 메시지를 보내세요. 질문하거나 일을 맡기세요.",
      mock: {
        ask: "오늘 팔로업할 사람이 누구야?",
        reply: "이번 주에 연락이 끊긴 리드가 세 명 있어요. 초안은 스레드에 있어요.",
      },
    },
    features: {
      heading: "채팅 그 이상",
      items: {
        triggers: {
          title: "봇이 먼저 나서요",
          body: "일정에 맞춰 또는 변화가 생기면 시작하고, 서로 일을 넘기며, 내가 필요할 때 먼저 물어봐요.",
        },
        computer: {
          title: "봇마다 컴퓨터가 있어요",
          body: "한 번 로그인해 두면 내가 쓰듯이 사이트를 사용해요.",
        },
        call: {
          title: "회의에 봇을 초대하세요",
          body: "Zoom, Google Meet, Teams에 참여해 회의록을 남겨요. 무엇이 결정됐는지 물어보세요.",
        },
        memory: {
          title: "봇은 갈수록 똑똑해져요",
          body: "배운 것을 기억하고 팀과 공유해요.",
        },
        teach: {
          title: "봇에게 방법을 보여 주세요",
          body: "봇의 컴퓨터에서 한 번 해 보이면 그 과정을 스킬로 저장해요.",
        },
        apps: {
          title: "쓰던 앱에서 일해요",
          body: "Gmail, GitHub, Notion, 그리고 모든 MCP 서버를 연결하세요.",
        },
      },
      mock: {
        calling: "전화 거는 중…",
        memory: "메모리",
        memoryNotes: ["짧은 답장을 선호함", "Acme 3월 갱신"],
        triggers: ["평일 9:00", "새 GitHub 이슈", "웹훅"],
        recording: "녹화 중",
        skillSaved: "스킬로 저장됨",
        signedIn: "로그인됨",
      },
    },
    security: {
      heading: "통제권은 언제나 내게",
      items: [
        {
          title: "전용 브라우저",
          body: "봇은 별도 컴퓨터에서 자기 브라우저로 일하고, 내 컴퓨터를 쓰기 전에는 먼저 물어봐요.",
        },
        {
          title: "비밀번호는 숨겨져요",
          body: "저장된 비밀번호와 카드 번호는 AI에게 보여 주지 않고 입력돼요.",
        },
        {
          title: "중요한 건 내가 승인",
          body: "이메일 전송이나 결제처럼 내 확인을 기다릴 작업을 정하세요.",
        },
      ],
    },
    testimonials: {
      heading: "다들 좋아해요",
      pause: "일시정지",
      play: "재생",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "질문",
      items: [
        {
          question: "Claude Pro/Max 또는 ChatGPT Plus/Pro 구독을 쓸 수 있나요?",
          answer:
            "네. Rakazo의 모델 설정에서 Claude Pro 또는 Max 요금제나 해당 ChatGPT 요금제로 로그인하세요. API 키를 연결해도 됩니다. 자세한 내용은 문서의 Model subscriptions를 확인하세요.",
        },
        {
          question: "로컬 모델을 쓸 수 있나요?",
          answer:
            "네. Ollama나 LM Studio 같은 로컬 OpenAI 호환 서버에 봇을 연결하세요. 봇마다 다른 모델을 쓸 수 있습니다.",
        },
        {
          question: "호스팅 플랜에는 무엇이 포함되나요?",
          answer:
            "클라우드 컴퓨터와 플랜에 따라 늘어나는 월 컴퓨터 시간이 포함되며, 컴퓨터는 최대 5대까지 동시에 실행할 수 있습니다. 초과 요금은 없습니다.",
        },
      ],
    },
    openSource: {
      heading: "오픈소스",
      copy: "Apache-2.0, 상업적 용도로도 무료입니다. 직접 실행하고 원하는 대로 수정하세요.",
      starOnGithub: "GitHub에서 Star",
      readTheDocs: "문서 읽기",
      cloudTitle: "Cloud",
    },
    cta: {
      heading: "첫 봇을 만나보세요",
      copy: "다음 할 일을 맡겨 보세요.",
      openSourceValue: "오픈소스",
      selfHostValue: "셀프 호스트",
      stats: [
        { value: "stars", label: "GitHub 스타" },
        { value: "license", label: "라이선스" },
        { value: "openSource", label: "모든 기능 무료" },
        { value: "selfHost", label: "당신 머신" },
      ],
    },
    footer: {
      navLabel: "푸터",
      languagesLabel: "언어",
      links: {
        docs: "문서",
        product: "제품",
        changelog: "변경 내역",
        submitPlugin: "플러그인 제출",
        enterprise: "엔터프라이즈",
        alternatives: "대안",
        marketplaces: "마켓플레이스",
        resources: "리소스",
        sandboxes: "샌드박스",
        integrationPlatforms: "통합 플랫폼",
        voiceProviders: "음성 제공업체",
        costCalculator: "AI 에이전트 비용 계산기",
        all: "전체",
        about: "소개",
        brand: "브랜드",
        affiliates: "제휴 프로그램",
        support: "지원",
        privacy: "개인정보 처리방침",
        terms: "이용약관",
        company: "회사",
        blog: "블로그",
        download: "다운로드",
      },
    },
  },
  zh: {
    title: "Rakazo | 开源 Grok Bot 替代品",
    description:
      "Rakazo 是开源的 Grok Bot 替代品。给每个 AI Bot 分配一份工作。它在自己的电脑上干活，记住学到的东西，模型由你选。",
    ogImageAlt: "Rakazo：真正属于你的 AI 队友。密钥、模型、机器，都归你所有。",
    availableLanguage: "Chinese",
    skipToContent: "跳到主要内容",
    nav: {
      home: "Rakazo 首页",
      primary: "主导航",
      menu: "菜单",
      docs: "文档",
      integrations: "集成",
      pricing: "价格",
      github: "GitHub",
      getStarted: "开始使用",
      openInNewTab: "在新标签页中打开",
      copyWordmark: "复制 SVG 格式文字标识",
      brandKit: "品牌资源",
    },
    hero: {
      eyebrow: "开源",
      heading: "真正属于你的开源 Grok Bot 替代品",
      lead: "你的 AI Bot 团队。它们在各自的电脑上干活，了解你的工作方式，你不在时也会继续工作。",
      getStarted: "开始使用",
      download: {
        mac: "下载 macOS 版",
        windows: "下载 Windows 版",
        linux: "下载 Linux 版",
        ios: "下载 iOS 版",
        android: "下载 Android 版",
      },
      viewOnGithub: "在 GitHub 上查看",
      setupWithAgent: "用你的智能体安装",
      copiedForAgent: "已为你的智能体复制",
      copyFailed: "复制失败。请重试。",
      usedBy: "加入 13,000+ 位专业人士，其中包括来自以下公司的人：",
    },
    selfHost: {
      heading: "自托管",
      copy: "在你自己的电脑或服务器上运行 Rakazo，模型随你选。",
      worksWith: "支持",
      mock: { weekdays: "工作日 9:00", approval: "需要审批", approve: "批准", deny: "拒绝" },
      features: [
        { title: "自选模型", body: "为每个 Bot 选择不同的模型。" },
        { title: "按时自动执行", body: "电脑关机时也照常工作。" },
        { title: "由你设定权限", body: "决定哪些操作需要你批准。" },
      ],
    },
    platforms: {
      heading: "随时随地",
      web: "网页版",
      desktop: "桌面端",
      mobile: "移动端",
    },
    roster: {
      heading: "给每个 Bot 分配工作",
      copy: "选个模板，按你的需求调整。",
      bots: ZH_ROSTER,
    },
    channels: {
      heading: "随时随地发消息",
      copy: "像对待同事一样，在 Slack 里 @ 机器人，或在 Teams 里给它发消息。向它提问，或把工作交给它。",
      mock: { ask: "今天该跟进谁？", reply: "本周有三个潜在客户没回音了。草稿已放在线程里。" },
    },
    features: {
      heading: "不止聊天",
      items: {
        triggers: {
          title: "机器人主动出击",
          body: "按计划或在情况变化时开始工作，互相分派任务，需要你时会来找你。",
        },
        computer: {
          title: "每个机器人都有一台电脑",
          body: "登录一次，它就能像你一样使用你的网站。",
        },
        call: {
          title: "邀请机器人参加会议",
          body: "它会加入 Zoom、Google Meet 或 Teams 并保存转录。会后问它做了哪些决定。",
        },
        memory: {
          title: "机器人越用越聪明",
          body: "它们记住学到的东西，并与团队共享。",
        },
        teach: {
          title: "演示给机器人看",
          body: "在它的电脑上做一遍任务，它会把步骤存成技能。",
        },
        apps: {
          title: "在你的应用里工作",
          body: "连接 Gmail、GitHub、Notion 以及任何 MCP 服务器。",
        },
      },
      mock: {
        calling: "呼叫中…",
        memory: "记忆",
        memoryNotes: ["喜欢简短回复", "Acme 三月续约"],
        triggers: ["工作日 9:00", "新的 GitHub issue", "Webhook"],
        recording: "录制中",
        skillSaved: "已存为技能",
        signedIn: "已登录",
      },
    },
    security: {
      heading: "一切由你掌控",
      items: [
        {
          title: "独立的浏览器",
          body: "机器人在独立电脑上用自己的浏览器工作，使用你的电脑前会先问你。",
        },
        { title: "密码不会外露", body: "保存的密码和卡号会直接填入，不会展示给 AI。" },
        { title: "重要操作由你批准", body: "选择哪些操作需要等你同意，比如发送邮件或付款。" },
      ],
    },
    testimonials: {
      heading: "大家都爱它",
      pause: "暂停",
      play: "播放",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "常见问题",
      items: [
        {
          question: "可以用我的 Claude Pro/Max 或 ChatGPT Plus/Pro 订阅吗？",
          answer:
            "可以。在 Rakazo 的模型设置中，用你的 Claude Pro 或 Max 套餐，或符合条件的 ChatGPT 套餐登录。你也可以连接 API 密钥。详情见文档中的 Model subscriptions。",
        },
        {
          question: "可以用本地模型吗？",
          answer:
            "可以。把 Bot 指向 Ollama 或 LM Studio 这类本地 OpenAI 兼容服务。每个 Bot 可以使用不同的模型。",
        },
        {
          question: "托管套餐包含什么？",
          answer:
            "一台云计算机，以及随套餐增加的每月计算机小时，最多同时运行 5 台计算机。没有超额费用。",
        },
      ],
    },
    openSource: {
      heading: "开源",
      copy: "Apache-2.0，可免费商用。自由运行、修改，按需定制。",
      starOnGithub: "在 GitHub 上点星",
      readTheDocs: "阅读文档",
      cloudTitle: "云端",
    },
    cta: {
      heading: "认识你的第一个 Bot",
      copy: "把下一项任务交给 Bot。",
      openSourceValue: "开源",
      selfHostValue: "自托管",
      stats: [
        { value: "stars", label: "GitHub 星标" },
        { value: "license", label: "许可证" },
        { value: "openSource", label: "全部功能，免费使用" },
        { value: "selfHost", label: "你的机器" },
      ],
    },
    footer: {
      navLabel: "页脚",
      languagesLabel: "语言",
      links: {
        docs: "文档",
        product: "产品",
        changelog: "更新日志",
        submitPlugin: "提交插件",
        enterprise: "企业版",
        alternatives: "替代方案",
        marketplaces: "云市场",
        resources: "资源",
        sandboxes: "沙箱",
        integrationPlatforms: "集成平台",
        voiceProviders: "语音服务商",
        costCalculator: "AI 智能体费用计算器",
        all: "全部",
        about: "关于",
        brand: "品牌",
        affiliates: "联盟计划",
        support: "支持",
        privacy: "隐私",
        terms: "条款",
        company: "公司",
        blog: "博客",
        download: "下载",
      },
    },
  },
  ja: {
    title: "Rakazo | オープンソースの Grok Bot 代替ツール",
    description:
      "Rakazo はオープンソースの Grok Bot 代替ツールです。AI ボットごとに仕事を任せましょう。ボットは自分のコンピューターで作業し、学んだことを覚え、好きなモデルで動きます。",
    ogImageAlt:
      "Rakazo。本当に自分のものにできる AI チームメイト。キーもモデルもマシンも、すべてあなたのもの。",
    availableLanguage: "Japanese",
    skipToContent: "本文へスキップ",
    nav: {
      home: "Rakazo ホーム",
      primary: "メインナビゲーション",
      menu: "メニュー",
      docs: "ドキュメント",
      integrations: "連携",
      pricing: "料金",
      github: "GitHub",
      getStarted: "はじめる",
      openInNewTab: "新しいタブで開く",
      copyWordmark: "ワードマークをSVGでコピー",
      brandKit: "ブランドキット",
    },
    hero: {
      eyebrow: "オープンソース",
      heading: "本当に自分のものにできる、オープンソースの Grok Bot 代替ツール",
      lead: "あなたの AI ボットチーム。それぞれが自分のコンピューターで働き、あなたの仕事のやり方を覚え、あなたが離れている間も作業を続けます。",
      getStarted: "はじめる",
      download: {
        mac: "macOS 版をダウンロード",
        windows: "Windows 版をダウンロード",
        linux: "Linux 版をダウンロード",
        ios: "iOS 版をダウンロード",
        android: "Android 版をダウンロード",
      },
      viewOnGithub: "GitHub で見る",
      setupWithAgent: "エージェントでセットアップ",
      copiedForAgent: "エージェント用にコピーしました",
      copyFailed: "コピーできませんでした。もう一度お試しください。",
      usedBy: "13,000人以上のプロフェッショナルが利用中。利用者の所属先:",
    },
    selfHost: {
      heading: "セルフホスト",
      copy: "自分のパソコンやサーバーで、好きなモデルを使って Rakazo を動かせます。",
      worksWith: "対応サービス",
      mock: { weekdays: "平日 9:00", approval: "承認が必要", approve: "承認", deny: "拒否" },
      features: [
        { title: "好きなモデルで", body: "ボットごとに別のモデルを選べます。" },
        {
          title: "スケジュールどおりに実行",
          body: "コンピューターの電源が切れていても動き続けます。",
        },
        { title: "制限はあなたが決める", body: "どの操作に承認が必要かを決められます。" },
      ],
    },
    platforms: {
      heading: "どこにいても",
      web: "Web",
      desktop: "デスクトップ",
      mobile: "モバイル",
    },
    roster: {
      heading: "ボットごとに仕事を任せましょう",
      copy: "テンプレートから始めて、自分好みに。",
      bots: JA_ROSTER,
    },
    channels: {
      heading: "どこからでもメッセージ",
      copy: "チームメイトと同じように、Slack でボットをメンションしたり Teams でメッセージを送ったり。質問も仕事の依頼もできます。",
      mock: {
        ask: "今日フォローすべき相手は？",
        reply: "今週返信が止まったリードが3件あります。下書きはスレッドにあります。",
      },
    },
    features: {
      heading: "チャットだけじゃない",
      items: {
        triggers: {
          title: "ボットが自分から動く",
          body: "スケジュールや変化をきっかけに動き出し、仕事を任せ合い、あなたが必要なときは声をかけます。",
        },
        computer: {
          title: "ボットごとにコンピューター",
          body: "一度サインインすれば、あなたと同じようにサイトを使います。",
        },
        call: {
          title: "会議にボットを招待",
          body: "Zoom、Google Meet、Teams に参加して文字起こしを残します。何が決まったかを後で聞けます。",
        },
        memory: {
          title: "ボットは使うほど賢くなる",
          body: "学んだことを覚えて、チームと共有します。",
        },
        teach: {
          title: "ボットにやり方を見せる",
          body: "ボットのコンピューターで一度やって見せれば、手順をスキルとして保存します。",
        },
        apps: {
          title: "いつものアプリで",
          body: "Gmail、GitHub、Notion、あらゆる MCP サーバーとつなげます。",
        },
      },
      mock: {
        calling: "発信中…",
        memory: "メモリー",
        memoryNotes: ["短い返信が好み", "Acme は3月に更新"],
        triggers: ["平日 9:00", "新しい GitHub issue", "Webhook"],
        recording: "録画中",
        skillSaved: "スキルとして保存",
        signedIn: "サインイン済み",
      },
    },
    security: {
      heading: "主導権はあなたに",
      items: [
        {
          title: "専用のブラウザー",
          body: "ボットは別のコンピューターで専用のブラウザーを使い、あなたのコンピューターを使う前には確認します。",
        },
        {
          title: "パスワードは見せない",
          body: "保存したパスワードやカード番号は、AI に見せずに入力されます。",
        },
        {
          title: "大事なことはあなたが承認",
          body: "メール送信や支払いなど、あなたの OK を待つ操作を選べます。",
        },
      ],
    },
    testimonials: {
      heading: "多くの人に愛用されています",
      pause: "一時停止",
      play: "再生",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "よくある質問",
      items: [
        {
          question: "Claude Pro/Max や ChatGPT Plus/Pro のサブスクリプションを使えますか？",
          answer:
            "はい。Rakazo のモデル設定で、Claude Pro または Max のプラン、あるいは対象の ChatGPT プランでサインインしてください。API キーを接続することもできます。詳しくはドキュメントの Model subscriptions をご覧ください。",
        },
        {
          question: "ローカルモデルを使えますか？",
          answer:
            "はい。Ollama や LM Studio などのローカルの OpenAI 互換サーバーにボットを接続できます。ボットごとに別のモデルを使えます。",
        },
        {
          question: "ホスト型プランには何が含まれますか？",
          answer:
            "クラウドコンピューターと、プランに応じて増える毎月のコンピューター時間が含まれ、同時に 5 台までコンピューターを使えます。超過料金はありません。",
        },
      ],
    },
    openSource: {
      heading: "オープンソース",
      copy: "Apache-2.0、商用利用も無料。自由に実行し、変更して、自分のものに。",
      starOnGithub: "GitHub で Star する",
      readTheDocs: "ドキュメントを読む",
      cloudTitle: "クラウド",
    },
    cta: {
      heading: "最初のボットを迎えましょう",
      copy: "次のタスクを任せてみましょう。",
      openSourceValue: "オープンソース",
      selfHostValue: "セルフホスト",
      stats: [
        { value: "stars", label: "GitHub スター" },
        { value: "license", label: "ライセンス" },
        { value: "openSource", label: "全機能を無料で" },
        { value: "selfHost", label: "あなたのマシン" },
      ],
    },
    footer: {
      navLabel: "フッター",
      languagesLabel: "言語",
      links: {
        docs: "ドキュメント",
        product: "製品",
        changelog: "変更履歴",
        submitPlugin: "プラグインを申請",
        enterprise: "エンタープライズ",
        alternatives: "代替ツール",
        marketplaces: "マーケットプレイス",
        resources: "リソース",
        sandboxes: "サンドボックス",
        integrationPlatforms: "連携プラットフォーム",
        voiceProviders: "音声プロバイダー",
        costCalculator: "AI エージェント費用計算ツール",
        all: "すべて",
        about: "概要",
        brand: "ブランド",
        affiliates: "アフィリエイト",
        support: "サポート",
        privacy: "プライバシー",
        terms: "利用規約",
        company: "会社情報",
        blog: "ブログ",
        download: "ダウンロード",
      },
    },
  },
  es: {
    title: "Rakazo | Alternativa de código abierto a Grok Bot",
    description:
      "Rakazo es la alternativa de código abierto a Grok Bot. Dale un trabajo a cada bot de IA. Trabaja en su propio ordenador, recuerda lo que aprende y usa el modelo que elijas.",
    ogImageAlt:
      "Rakazo. Compañeros de IA que de verdad son tuyos. Tus claves, tu modelo, tu máquina.",
    availableLanguage: "Spanish",
    skipToContent: "Saltar al contenido",
    nav: {
      home: "Inicio de Rakazo",
      primary: "Navegación principal",
      menu: "Menú",
      docs: "Documentación",
      integrations: "Integraciones",
      pricing: "Precios",
      github: "GitHub",
      getStarted: "Empezar",
      openInNewTab: "Abrir en una pestaña nueva",
      copyWordmark: "Copiar logotipo de texto como SVG",
      brandKit: "Kit de marca",
    },
    hero: {
      eyebrow: "Código abierto",
      heading: "La alternativa de código abierto a Grok Bot que de verdad es tuya",
      lead: "Tu equipo de bots de IA. Trabajan en sus propios ordenadores, aprenden cómo trabajas y siguen adelante mientras no estás.",
      getStarted: "Empezar",
      download: {
        mac: "Descargar para macOS",
        windows: "Descargar para Windows",
        linux: "Descargar para Linux",
        ios: "Descargar para iOS",
        android: "Descargar para Android",
      },
      viewOnGithub: "Ver en GitHub",
      setupWithAgent: "Configurar con tu agente",
      copiedForAgent: "Copiado para tu agente",
      copyFailed: "No se pudo copiar. Inténtalo de nuevo.",
      usedBy: "Únete a más de 13.000 profesionales, incluidas personas de:",
    },
    selfHost: {
      heading: "Autoalojado",
      copy: "Ejecuta Rakazo en tu propio ordenador o servidor, con el modelo que quieras.",
      worksWith: "Funciona con",
      mock: {
        weekdays: "Días laborables a las 9:00",
        approval: "Requiere aprobación",
        approve: "Aprobar",
        deny: "Denegar",
      },
      features: [
        { title: "Tu modelo", body: "Elige un modelo distinto para cada bot." },
        { title: "Trabaja según un horario", body: "Sigue trabajando con tu computadora apagada." },
        { title: "Tú pones los límites", body: "Decide qué acciones necesitan tu aprobación." },
      ],
    },
    platforms: {
      heading: "Dondequiera que estés",
      web: "Web",
      desktop: "Escritorio",
      mobile: "Móvil",
    },
    roster: {
      heading: "Dale un trabajo a cada bot",
      copy: "Empieza con una plantilla. Hazla tuya.",
      bots: ES_ROSTER,
    },
    channels: {
      heading: "Escríbeles desde cualquier lugar",
      copy: "Menciona a un bot en Slack o escríbele en Teams, como a cualquier compañero. Hazle preguntas o encárgale trabajo.",
      mock: {
        ask: "¿quién necesita un seguimiento hoy?",
        reply: "Tres leads dejaron de responder esta semana. Los borradores están en el hilo.",
      },
    },
    features: {
      heading: "Más que un chat",
      items: {
        triggers: {
          title: "Los bots toman la iniciativa",
          body: "Empiezan según un horario o cuando algo cambia, se pasan tareas entre ellos y te avisan cuando te necesitan.",
        },
        computer: {
          title: "Cada bot tiene una computadora",
          body: "Inicia sesión una vez y usará tus sitios como lo harías tú.",
        },
        call: {
          title: "Invita a un bot a tus reuniones",
          body: "Se une a Zoom, Google Meet o Teams y guarda una transcripción. Pregúntale qué se decidió.",
        },
        memory: {
          title: "Los bots son cada vez más listos",
          body: "Recuerdan lo que aprenden y lo comparten con el equipo.",
        },
        teach: {
          title: "Enséñale a un bot cómo se hace",
          body: "Haz una tarea una vez en su computadora y guardará los pasos como una habilidad.",
        },
        apps: {
          title: "Trabaja en tus apps",
          body: "Conecta Gmail, GitHub, Notion y cualquier servidor MCP.",
        },
      },
      mock: {
        calling: "Llamando…",
        memory: "Memoria",
        memoryNotes: ["Prefiere respuestas cortas", "Acme renueva en marzo"],
        triggers: ["Días laborables a las 9:00", "Nuevo issue de GitHub", "Webhook"],
        recording: "Grabando",
        skillSaved: "Guardado como habilidad",
        signedIn: "Sesión iniciada",
      },
    },
    security: {
      heading: "Tú tienes el control",
      items: [
        {
          title: "Su propio navegador",
          body: "Los bots trabajan en su propio navegador en una computadora aparte y te preguntan antes de usar la tuya.",
        },
        {
          title: "Contraseñas ocultas",
          body: "Las contraseñas y números de tarjeta guardados se escriben sin mostrárselos a la IA.",
        },
        {
          title: "Tú apruebas lo importante",
          body: "Elige qué acciones esperan tu visto bueno, como enviar un correo o pagar.",
        },
      ],
    },
    testimonials: {
      heading: "A la gente le encanta",
      pause: "Pausar",
      play: "Reproducir",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "Preguntas frecuentes",
      items: [
        {
          question: "¿Puedo usar mi suscripción a Claude Pro/Max o ChatGPT Plus/Pro?",
          answer:
            "Sí. En la configuración de modelos de Rakazo, inicia sesión con tu plan Claude Pro o Max, o con un plan compatible de ChatGPT. También puedes conectar una clave de API. Consulta Model subscriptions en la documentación para más detalles.",
        },
        {
          question: "¿Puedo usar un modelo local?",
          answer:
            "Sí. Conecta un bot a un servidor local compatible con OpenAI, como Ollama o LM Studio. Cada bot puede usar un modelo distinto.",
        },
        {
          question: "¿Qué incluye el plan alojado?",
          answer:
            "Una computadora en la nube y una asignación mensual de horas de computadora que crece con tu plan, con hasta 5 computadoras funcionando a la vez. No hay cargos por exceso.",
        },
      ],
    },
    openSource: {
      heading: "Código abierto",
      copy: "Apache-2.0, gratis para uso comercial. Ejecútalo, modifícalo, hazlo tuyo.",
      starOnGithub: "Dar una estrella en GitHub",
      readTheDocs: "Leer la documentación",
      cloudTitle: "Cloud",
    },
    cta: {
      heading: "Conoce a tu primer bot",
      copy: "Delégale tu próxima tarea.",
      openSourceValue: "Código abierto",
      selfHostValue: "Autoalojado",
      stats: [
        { value: "stars", label: "Estrellas en GitHub" },
        { value: "license", label: "Licencia" },
        { value: "openSource", label: "Todas las funciones, gratis" },
        { value: "selfHost", label: "Tu máquina" },
      ],
    },
    footer: {
      navLabel: "Pie de página",
      languagesLabel: "Idioma",
      links: {
        docs: "Documentación",
        product: "Producto",
        changelog: "Novedades",
        submitPlugin: "Enviar un plugin",
        enterprise: "Empresas",
        alternatives: "Alternativas",
        marketplaces: "Marketplaces",
        resources: "Recursos",
        sandboxes: "Sandboxes",
        integrationPlatforms: "Plataformas de integración",
        voiceProviders: "Proveedores de voz",
        costCalculator: "Calculadora de costos de agentes de IA",
        all: "Todas",
        about: "Acerca de",
        brand: "Marca",
        affiliates: "Afiliados",
        support: "Soporte",
        privacy: "Privacidad",
        terms: "Términos",
        company: "Empresa",
        blog: "Blog",
        download: "Descargar",
      },
    },
  },
  fr: {
    title: "Rakazo | Alternative open source à Grok Bot",
    description:
      "Rakazo est l’alternative open source à Grok Bot. Confiez une mission à chaque bot IA. Il travaille sur son propre ordinateur, retient ce qu’il apprend et fonctionne avec le modèle de votre choix.",
    ogImageAlt:
      "Rakazo. Des coéquipiers IA qui vous appartiennent vraiment. Vos clés, votre modèle, votre machine.",
    availableLanguage: "French",
    skipToContent: "Aller au contenu",
    nav: {
      home: "Accueil Rakazo",
      primary: "Navigation principale",
      menu: "Menu",
      docs: "Documentation",
      integrations: "Intégrations",
      pricing: "Tarifs",
      github: "GitHub",
      getStarted: "Commencer",
      openInNewTab: "Ouvrir dans un nouvel onglet",
      copyWordmark: "Copier le logotype en SVG",
      brandKit: "Kit de marque",
    },
    hero: {
      eyebrow: "Open source",
      heading: "L’alternative open source à Grok Bot qui vous appartient vraiment",
      lead: "Votre équipe de bots IA. Ils travaillent sur leurs propres ordinateurs, apprennent votre façon de travailler et continuent pendant votre absence.",
      getStarted: "Commencer",
      download: {
        mac: "Télécharger pour macOS",
        windows: "Télécharger pour Windows",
        linux: "Télécharger pour Linux",
        ios: "Télécharger pour iOS",
        android: "Télécharger pour Android",
      },
      viewOnGithub: "Voir sur GitHub",
      setupWithAgent: "Configurer avec votre agent",
      copiedForAgent: "Copié pour votre agent",
      copyFailed: "Échec de la copie. Réessayez.",
      usedBy: "Rejoignez plus de 13 000 professionnels, dont des personnes de :",
    },
    selfHost: {
      heading: "Auto-hébergé",
      copy: "Exécutez Rakazo sur votre propre ordinateur ou serveur, avec le modèle de votre choix.",
      worksWith: "Fonctionne avec",
      mock: {
        weekdays: "Jours ouvrés à 9:00",
        approval: "Approbation requise",
        approve: "Approuver",
        deny: "Refuser",
      },
      features: [
        { title: "Votre modèle", body: "Choisissez un modèle différent pour chaque bot." },
        {
          title: "Travaille selon un planning",
          body: "Continue de travailler, même ordinateur éteint.",
        },
        {
          title: "Vous fixez les limites",
          body: "Décidez quelles actions nécessitent votre approbation.",
        },
      ],
    },
    platforms: {
      heading: "Où que vous soyez",
      web: "Web",
      desktop: "Ordinateur",
      mobile: "Mobile",
    },
    roster: {
      heading: "Confiez une mission à chaque bot",
      copy: "Partez d’un modèle. Adaptez-le à vos besoins.",
      bots: FR_ROSTER,
    },
    channels: {
      heading: "Écrivez-leur partout",
      copy: "Mentionnez un bot dans Slack ou écrivez-lui dans Teams, comme à n’importe quel collègue. Posez-lui des questions ou confiez-lui du travail.",
      mock: {
        ask: "qui a besoin d’une relance aujourd’hui ?",
        reply: "Trois prospects ne répondent plus cette semaine. Les brouillons sont dans le fil.",
      },
    },
    features: {
      heading: "Plus qu’un chat",
      items: {
        triggers: {
          title: "Les bots prennent l’initiative",
          body: "Ils démarrent selon un planning ou quand quelque chose change, se passent le relais et vous sollicitent quand il le faut.",
        },
        computer: {
          title: "Chaque bot dispose d’un ordinateur",
          body: "Connectez-le une fois et il utilise vos sites comme vous le feriez.",
        },
        call: {
          title: "Invitez un bot à vos réunions",
          body: "Il rejoint Zoom, Google Meet ou Teams et garde une transcription. Demandez-lui ce qui a été décidé.",
        },
        memory: {
          title: "Les bots s’améliorent avec le temps",
          body: "Ils retiennent ce qu’ils apprennent et le partagent avec l’équipe.",
        },
        teach: {
          title: "Montrez à un bot comment faire",
          body: "Faites une tâche une fois sur son ordinateur et il enregistre les étapes comme compétence.",
        },
        apps: {
          title: "Travaille dans vos apps",
          body: "Connectez Gmail, GitHub, Notion et n’importe quel serveur MCP.",
        },
      },
      mock: {
        calling: "Appel en cours…",
        memory: "Mémoire",
        memoryNotes: ["Préfère les réponses courtes", "Acme renouvelle en mars"],
        triggers: ["Jours ouvrés à 9:00", "Nouvelle issue GitHub", "Webhook"],
        recording: "Enregistrement",
        skillSaved: "Enregistré comme compétence",
        signedIn: "Connecté",
      },
    },
    security: {
      heading: "Vous gardez le contrôle",
      items: [
        {
          title: "Son propre navigateur",
          body: "Les bots travaillent dans leur propre navigateur sur un ordinateur séparé et vous demandent avant d’utiliser le vôtre.",
        },
        {
          title: "Mots de passe cachés",
          body: "Les mots de passe et numéros de carte enregistrés sont saisis sans être montrés à l’IA.",
        },
        {
          title: "Vous approuvez l’essentiel",
          body: "Choisissez les actions qui attendent votre accord, comme envoyer un e-mail ou payer.",
        },
      ],
    },
    testimonials: {
      heading: "Ils l’adorent",
      pause: "Pause",
      play: "Lecture",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "FAQ",
      items: [
        {
          question: "Puis-je utiliser mon abonnement Claude Pro/Max ou ChatGPT Plus/Pro ?",
          answer:
            "Oui. Dans les réglages des modèles de Rakazo, connectez-vous avec votre offre Claude Pro ou Max, ou avec une offre ChatGPT éligible. Vous pouvez aussi connecter une clé API. Consultez Model subscriptions dans la documentation pour en savoir plus.",
        },
        {
          question: "Puis-je utiliser un modèle local ?",
          answer:
            "Oui. Reliez un bot à un serveur local compatible OpenAI comme Ollama ou LM Studio. Chaque bot peut utiliser un modèle différent.",
        },
        {
          question: "Que comprend l’offre hébergée ?",
          answer:
            "Un ordinateur cloud et un forfait mensuel d’heures-ordinateur qui augmente avec votre offre, avec jusqu’à 5 ordinateurs en même temps. Il n’y a aucun frais de dépassement.",
        },
      ],
    },
    openSource: {
      heading: "Open source",
      copy: "Apache-2.0, gratuit pour un usage commercial. Exécutez-le, modifiez-le, appropriez-le-vous.",
      starOnGithub: "Ajouter une étoile sur GitHub",
      readTheDocs: "Lire la documentation",
      cloudTitle: "Cloud",
    },
    cta: {
      heading: "Rencontrez votre premier bot",
      copy: "Confiez-lui votre prochaine tâche.",
      openSourceValue: "Open source",
      selfHostValue: "Auto-hébergé",
      stats: [
        { value: "stars", label: "Étoiles GitHub" },
        { value: "license", label: "Licence" },
        { value: "openSource", label: "Toutes les fonctionnalités, gratuites" },
        { value: "selfHost", label: "Votre machine" },
      ],
    },
    footer: {
      navLabel: "Pied de page",
      languagesLabel: "Langue",
      links: {
        docs: "Documentation",
        product: "Produit",
        changelog: "Nouveautés",
        submitPlugin: "Proposer un plugin",
        enterprise: "Entreprise",
        alternatives: "Alternatives",
        marketplaces: "Places de marché",
        resources: "Ressources",
        sandboxes: "Sandbox",
        integrationPlatforms: "Plateformes d'intégration",
        voiceProviders: "Fournisseurs de voix",
        costCalculator: "Calculateur de coût d’agent IA",
        all: "Toutes",
        about: "À propos",
        brand: "Marque",
        affiliates: "Affiliation",
        support: "Support",
        privacy: "Confidentialité",
        terms: "Conditions",
        company: "Entreprise",
        blog: "Blog",
        download: "Télécharger",
      },
    },
  },
  "pt-br": {
    title: "Rakazo | Alternativa de código aberto ao Grok Bot",
    description:
      "Rakazo é a alternativa de código aberto ao Grok Bot. Dê um trabalho a cada bot de IA. Ele trabalha no próprio computador, lembra do que aprende e roda com o modelo que você escolher.",
    ogImageAlt:
      "Rakazo. Colegas de IA que são realmente seus. Suas chaves, seu modelo, sua máquina.",
    availableLanguage: "Portuguese",
    skipToContent: "Pular para o conteúdo",
    nav: {
      home: "Página inicial do Rakazo",
      primary: "Navegação principal",
      menu: "Menu",
      docs: "Documentação",
      integrations: "Integrações",
      pricing: "Preços",
      github: "GitHub",
      getStarted: "Começar",
      openInNewTab: "Abrir em nova aba",
      copyWordmark: "Copiar logotipo em texto como SVG",
      brandKit: "Kit de marca",
    },
    hero: {
      eyebrow: "Código aberto",
      heading: "A alternativa de código aberto ao Grok Bot que é realmente sua",
      lead: "Sua equipe de bots de IA. Eles trabalham nos próprios computadores, aprendem como você trabalha e continuam enquanto você está fora.",
      getStarted: "Começar",
      download: {
        mac: "Baixar para macOS",
        windows: "Baixar para Windows",
        linux: "Baixar para Linux",
        ios: "Baixar para iOS",
        android: "Baixar para Android",
      },
      viewOnGithub: "Ver no GitHub",
      setupWithAgent: "Configurar com seu agente",
      copiedForAgent: "Copiado para seu agente",
      copyFailed: "Falha ao copiar. Tente novamente.",
      usedBy: "Junte-se a mais de 13.000 profissionais, incluindo pessoas da:",
    },
    selfHost: {
      heading: "Auto-hospedado",
      copy: "Rode o Rakazo no seu computador ou servidor, com o modelo que quiser.",
      worksWith: "Funciona com",
      mock: {
        weekdays: "Dias úteis às 9:00",
        approval: "Aprovação necessária",
        approve: "Aprovar",
        deny: "Negar",
      },
      features: [
        { title: "Seu modelo", body: "Escolha um modelo diferente para cada bot." },
        {
          title: "Trabalha com agendamento",
          body: "Continua trabalhando com seu computador desligado.",
        },
        { title: "Você define os limites", body: "Decida quais ações precisam da sua aprovação." },
      ],
    },
    platforms: {
      heading: "Onde você estiver",
      web: "Web",
      desktop: "Desktop",
      mobile: "Celular",
    },
    roster: {
      heading: "Dê um trabalho a cada bot",
      copy: "Comece com um template. Deixe do seu jeito.",
      bots: PT_BR_ROSTER,
    },
    channels: {
      heading: "Fale com eles em qualquer lugar",
      copy: "Mencione um bot no Slack ou mande mensagem no Teams, como para qualquer colega. Faça perguntas ou passe trabalho para ele.",
      mock: {
        ask: "quem precisa de um follow-up hoje?",
        reply: "Três leads sumiram esta semana. Os rascunhos estão na conversa.",
      },
    },
    features: {
      heading: "Mais que um chat",
      items: {
        triggers: {
          title: "Os bots tomam a iniciativa",
          body: "Começam por agendamento ou quando algo muda, passam tarefas entre si e chamam você quando precisam.",
        },
        computer: {
          title: "Cada bot tem um computador",
          body: "Faça login uma vez e ele usa seus sites como você usaria.",
        },
        call: {
          title: "Convide um bot para suas reuniões",
          body: "Ele entra no Zoom, Google Meet ou Teams e guarda a transcrição. Pergunte o que foi decidido.",
        },
        memory: {
          title: "Bots cada vez mais espertos",
          body: "Eles lembram o que aprendem e compartilham com a equipe.",
        },
        teach: {
          title: "Mostre a um bot como se faz",
          body: "Faça uma tarefa uma vez no computador dele e ele salva os passos como uma habilidade.",
        },
        apps: {
          title: "Funciona nos seus apps",
          body: "Conecte Gmail, GitHub, Notion e qualquer servidor MCP.",
        },
      },
      mock: {
        calling: "Ligando…",
        memory: "Memória",
        memoryNotes: ["Prefere respostas curtas", "Acme renova em março"],
        triggers: ["Dias úteis às 9:00", "Nova issue no GitHub", "Webhook"],
        recording: "Gravando",
        skillSaved: "Salvo como habilidade",
        signedIn: "Conectado",
      },
    },
    security: {
      heading: "Você no controle",
      items: [
        {
          title: "Navegador próprio",
          body: "Os bots trabalham no próprio navegador em um computador separado e pedem antes de usar o seu.",
        },
        {
          title: "Senhas ficam ocultas",
          body: "Senhas e números de cartão salvos são digitados sem serem mostrados à IA.",
        },
        {
          title: "Você aprova o que importa",
          body: "Escolha quais ações esperam seu OK, como enviar um e-mail ou pagar.",
        },
      ],
    },
    testimonials: {
      heading: "As pessoas adoram",
      pause: "Pausar",
      play: "Reproduzir",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "Perguntas frequentes",
      items: [
        {
          question: "Posso usar minha assinatura do Claude Pro/Max ou ChatGPT Plus/Pro?",
          answer:
            "Sim. Nas configurações de modelos do Rakazo, entre com seu plano Claude Pro ou Max ou com um plano elegível do ChatGPT. Você também pode conectar uma chave de API. Veja Model subscriptions na documentação para mais detalhes.",
        },
        {
          question: "Posso usar um modelo local?",
          answer:
            "Sim. Aponte um bot para um servidor local compatível com OpenAI, como Ollama ou LM Studio. Cada bot pode usar um modelo diferente.",
        },
        {
          question: "O que o plano hospedado inclui?",
          answer:
            "Um computador na nuvem e uma cota mensal de horas de computador que cresce com o seu plano, com até 5 computadores rodando ao mesmo tempo. Não há cobrança por excedente.",
        },
      ],
    },
    openSource: {
      heading: "Código aberto",
      copy: "Apache-2.0, gratuito para uso comercial. Rode, modifique, deixe do seu jeito.",
      starOnGithub: "Dar estrela no GitHub",
      readTheDocs: "Ler a documentação",
      cloudTitle: "Cloud",
    },
    cta: {
      heading: "Conheça seu primeiro bot",
      copy: "Entregue sua próxima tarefa.",
      openSourceValue: "Código aberto",
      selfHostValue: "Auto-hospedado",
      stats: [
        { value: "stars", label: "Estrelas no GitHub" },
        { value: "license", label: "Licença" },
        { value: "openSource", label: "Todos os recursos, grátis" },
        { value: "selfHost", label: "Sua máquina" },
      ],
    },
    footer: {
      navLabel: "Rodapé",
      languagesLabel: "Idioma",
      links: {
        docs: "Documentação",
        product: "Produto",
        changelog: "Novidades",
        submitPlugin: "Enviar um plugin",
        enterprise: "Empresas",
        alternatives: "Alternativas",
        marketplaces: "Marketplaces",
        resources: "Recursos",
        sandboxes: "Sandboxes",
        integrationPlatforms: "Plataformas de integração",
        voiceProviders: "Provedores de voz",
        costCalculator: "Calculadora de custo de agentes de IA",
        all: "Todas",
        about: "Sobre",
        brand: "Marca",
        affiliates: "Afiliados",
        support: "Suporte",
        privacy: "Privacidade",
        terms: "Termos",
        company: "Empresa",
        blog: "Blog",
        download: "Baixar",
      },
    },
  },
  nl: {
    title: "Rakazo | Open source alternatief voor Grok Bot",
    description:
      "Rakazo is het open source alternatief voor Grok Bot. Geef elke AI-bot een taak. Hij werkt op zijn eigen computer, onthoudt wat hij leert en draait op het model dat jij kiest.",
    ogImageAlt:
      "Rakazo. AI-teamgenoten die echt van jou zijn. Jouw keys, jouw model, jouw machine.",
    availableLanguage: "Dutch",
    skipToContent: "Naar inhoud springen",
    nav: {
      home: "Rakazo-startpagina",
      primary: "Hoofdnavigatie",
      menu: "Menu",
      docs: "Docs",
      integrations: "Integraties",
      pricing: "Prijzen",
      github: "GitHub",
      getStarted: "Aan de slag",
      openInNewTab: "Openen in nieuw tabblad",
      copyWordmark: "Woordmerk kopiëren als SVG",
      brandKit: "Merkkit",
    },
    hero: {
      eyebrow: "Open source",
      heading: "Het open source alternatief voor Grok Bot dat echt van jou is",
      lead: "Je team van AI-bots. Ze werken op hun eigen computers, leren hoe jij werkt en gaan door terwijl je weg bent.",
      getStarted: "Aan de slag",
      download: {
        mac: "Downloaden voor macOS",
        windows: "Downloaden voor Windows",
        linux: "Downloaden voor Linux",
        ios: "Downloaden voor iOS",
        android: "Downloaden voor Android",
      },
      viewOnGithub: "Bekijken op GitHub",
      setupWithAgent: "Instellen met je agent",
      copiedForAgent: "Gekopieerd voor je agent",
      copyFailed: "Kopiëren mislukt. Probeer het opnieuw.",
      usedBy: "Sluit je aan bij meer dan 13.000 professionals, onder wie mensen van:",
    },
    selfHost: {
      heading: "Zelf gehost",
      copy: "Draai Rakazo op je eigen computer of server, met elk model.",
      worksWith: "Werkt met",
      mock: {
        weekdays: "Werkdagen om 9:00",
        approval: "Goedkeuring vereist",
        approve: "Goedkeuren",
        deny: "Weigeren",
      },
      features: [
        { title: "Jouw model", body: "Kies voor elke bot een ander model." },
        { title: "Werkt volgens schema", body: "Blijft werken, ook als je computer uit staat." },
        {
          title: "Jij bepaalt de grenzen",
          body: "Bepaal welke acties jouw goedkeuring nodig hebben.",
        },
      ],
    },
    platforms: {
      heading: "Waar je ook bent",
      web: "Web",
      desktop: "Desktop",
      mobile: "Mobiel",
    },
    roster: {
      heading: "Geef elke bot een taak",
      copy: "Begin met een sjabloon. Maak het je eigen.",
      bots: NL_ROSTER,
    },
    channels: {
      heading: "Stuur ze overal een bericht",
      copy: "Noem een bot in Slack of stuur hem een bericht in Teams, net als elke collega. Stel vragen of geef hem werk.",
      mock: {
        ask: "wie heeft vandaag een follow-up nodig?",
        reply: "Drie leads zijn deze week stil geworden. De concepten staan in de thread.",
      },
    },
    features: {
      heading: "Meer dan chat",
      items: {
        triggers: {
          title: "Bots nemen het initiatief",
          body: "Ze starten volgens schema of als er iets verandert, geven elkaar werk door en melden zich als ze je nodig hebben.",
        },
        computer: {
          title: "Elke bot heeft een computer",
          body: "Log hem één keer in en hij gebruikt je sites zoals jij dat zou doen.",
        },
        call: {
          title: "Nodig een bot uit voor je meetings",
          body: "Hij neemt deel aan Zoom, Google Meet of Teams en bewaart een transcript. Vraag wat er besloten is.",
        },
        memory: {
          title: "Bots worden steeds slimmer",
          body: "Ze onthouden wat ze leren en delen het met het team.",
        },
        teach: {
          title: "Laat een bot zien hoe het moet",
          body: "Doe een taak één keer voor op zijn computer en hij slaat de stappen op als skill.",
        },
        apps: {
          title: "Werkt in je apps",
          body: "Koppel Gmail, GitHub, Notion en elke MCP-server.",
        },
      },
      mock: {
        calling: "Belt…",
        memory: "Geheugen",
        memoryNotes: ["Houdt van korte antwoorden", "Acme verlengt in maart"],
        triggers: ["Werkdagen om 9:00", "Nieuw GitHub-issue", "Webhook"],
        recording: "Opname",
        skillSaved: "Opgeslagen als skill",
        signedIn: "Ingelogd",
      },
    },
    security: {
      heading: "Jij houdt de controle",
      items: [
        {
          title: "Eigen browser",
          body: "Bots werken in hun eigen browser op een aparte computer en vragen het voordat ze de jouwe gebruiken.",
        },
        {
          title: "Wachtwoorden blijven verborgen",
          body: "Opgeslagen wachtwoorden en kaartnummers worden ingevuld zonder ze aan de AI te tonen.",
        },
        {
          title: "Jij keurt goed wat telt",
          body: "Kies welke acties op jouw akkoord wachten, zoals een e-mail sturen of betalen.",
        },
      ],
    },
    testimonials: {
      heading: "Mensen zijn er dol op",
      pause: "Pauzeren",
      play: "Afspelen",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "FAQ",
      items: [
        {
          question: "Kan ik mijn Claude Pro/Max- of ChatGPT Plus/Pro-abonnement gebruiken?",
          answer:
            "Ja. Log in via de modelinstellingen van Rakazo met je Claude Pro- of Max-abonnement, of met een geschikt ChatGPT-abonnement. Je kunt ook een API-sleutel koppelen. Zie Model subscriptions in de documentatie voor details.",
        },
        {
          question: "Kan ik een lokaal model draaien?",
          answer:
            "Ja. Laat een bot naar een lokale OpenAI-compatibele server wijzen, zoals Ollama of LM Studio. Elke bot kan een ander model gebruiken.",
        },
        {
          question: "Wat zit er in het gehoste abonnement?",
          answer:
            "Een cloudcomputer en een maandelijks tegoed aan computeruren dat meegroeit met je abonnement, met tot 5 computers tegelijk. Er zijn geen extra kosten bij overschrijding.",
        },
      ],
    },
    openSource: {
      heading: "Open source",
      copy: "Apache-2.0, gratis voor commercieel gebruik. Draai het, pas het aan, maak het je eigen.",
      starOnGithub: "Ster geven op GitHub",
      readTheDocs: "Lees de docs",
      cloudTitle: "Cloud",
    },
    cta: {
      heading: "Maak kennis met je eerste bot",
      copy: "Draag je volgende taak over.",
      openSourceValue: "Open source",
      selfHostValue: "Zelf hosten",
      stats: [
        { value: "stars", label: "GitHub-sterren" },
        { value: "license", label: "Licentie" },
        { value: "openSource", label: "Alle functies, gratis" },
        { value: "selfHost", label: "Jouw machine" },
      ],
    },
    footer: {
      navLabel: "Voettekst",
      languagesLabel: "Taal",
      links: {
        docs: "Documentatie",
        product: "Product",
        changelog: "Wijzigingslog",
        submitPlugin: "Plugin indienen",
        enterprise: "Enterprise",
        alternatives: "Alternatieven",
        marketplaces: "Marktplaatsen",
        resources: "Bronnen",
        sandboxes: "Sandboxes",
        integrationPlatforms: "Integratieplatforms",
        voiceProviders: "Spraakproviders",
        costCalculator: "Kostencalculator voor AI-agents",
        all: "Alle",
        about: "Over ons",
        brand: "Merk",
        affiliates: "Affiliateprogramma",
        support: "Support",
        privacy: "Privacy",
        terms: "Voorwaarden",
        company: "Bedrijf",
        blog: "Blog",
        download: "Downloaden",
      },
    },
  },
  ru: {
    title: "Rakazo | Альтернатива Grok Bot с открытым исходным кодом",
    description:
      "Rakazo: альтернатива Grok Bot с открытым исходным кодом. Дайте каждому ИИ-боту работу. Он работает на своём компьютере, запоминает то, чему научился, и использует выбранную вами модель.",
    ogImageAlt:
      "Rakazo. ИИ-коллеги, которые действительно принадлежат вам. Ваши ключи, ваша модель, ваш компьютер.",
    availableLanguage: "Russian",
    skipToContent: "Перейти к содержимому",
    nav: {
      home: "Главная Rakazo",
      primary: "Основная навигация",
      menu: "Меню",
      docs: "Документация",
      integrations: "Интеграции",
      pricing: "Цены",
      github: "GitHub",
      getStarted: "Начать",
      openInNewTab: "Открыть в новой вкладке",
      copyWordmark: "Копировать надпись логотипа в SVG",
      brandKit: "Брендбук",
    },
    hero: {
      eyebrow: "Открытый исходный код",
      heading: "Альтернатива Grok Bot с открытым исходным кодом, которая действительно ваша",
      lead: "Ваша команда ИИ-ботов. Они работают на своих компьютерах, учатся тому, как работаете вы, и продолжают, пока вас нет.",
      getStarted: "Начать",
      download: {
        mac: "Скачать для macOS",
        windows: "Скачать для Windows",
        linux: "Скачать для Linux",
        ios: "Скачать для iOS",
        android: "Скачать для Android",
      },
      viewOnGithub: "Открыть на GitHub",
      setupWithAgent: "Настроить с помощью агента",
      copiedForAgent: "Скопировано для агента",
      copyFailed: "Не удалось скопировать. Попробуйте ещё раз.",
      usedBy: "Присоединяйтесь к более чем 13 000 профессионалов, включая сотрудников:",
    },
    selfHost: {
      heading: "На своём сервере",
      copy: "Запускайте Rakazo на своём компьютере или сервере с любой моделью.",
      worksWith: "Работает с",
      mock: {
        weekdays: "По будням в 9:00",
        approval: "Требуется одобрение",
        approve: "Утвердить",
        deny: "Запретить",
      },
      features: [
        { title: "Ваша модель", body: "Выберите свою модель для каждого бота." },
        { title: "Работа по расписанию", body: "Работает, даже когда компьютер выключен." },
        { title: "Границы задаёте вы", body: "Решайте, какие действия требуют вашего одобрения." },
      ],
    },
    platforms: {
      heading: "Где бы вы ни были",
      web: "Веб",
      desktop: "Компьютер",
      mobile: "Телефон",
    },
    roster: {
      heading: "Дайте каждому боту работу",
      copy: "Начните с шаблона. Настройте под себя.",
      bots: RU_ROSTER,
    },
    channels: {
      heading: "Пишите им где угодно",
      copy: "Упомяните бота в Slack или напишите ему в Teams, как любому коллеге. Задайте вопрос или поручите работу.",
      mock: {
        ask: "кому сегодня нужно напомнить о себе?",
        reply: "Три лида замолчали на этой неделе. Черновики в треде.",
      },
    },
    features: {
      heading: "Больше, чем чат",
      items: {
        triggers: {
          title: "Боты проявляют инициативу",
          body: "Начинают по расписанию или когда что-то меняется, передают работу друг другу и обращаются к вам, когда нужно.",
        },
        computer: {
          title: "У каждого бота есть компьютер",
          body: "Войдите один раз, и бот будет пользоваться вашими сайтами так же, как вы.",
        },
        call: {
          title: "Пригласите бота на встречу",
          body: "Он подключится к Zoom, Google Meet или Teams и сохранит расшифровку. Спросите его, что решили.",
        },
        memory: {
          title: "Боты становятся умнее",
          body: "Они запоминают то, чему научились, и делятся этим с командой.",
        },
        teach: {
          title: "Покажите боту, как это делается",
          body: "Выполните задачу один раз на его компьютере, и он сохранит шаги как навык.",
        },
        apps: {
          title: "Работает в ваших приложениях",
          body: "Подключите Gmail, GitHub, Notion и любой MCP-сервер.",
        },
      },
      mock: {
        calling: "Вызов…",
        memory: "Память",
        memoryNotes: ["Предпочитает короткие ответы", "Acme продлевает в марте"],
        triggers: ["По будням в 9:00", "Новый issue в GitHub", "Вебхук"],
        recording: "Запись",
        skillSaved: "Сохранено как навык",
        signedIn: "Вход выполнен",
      },
    },
    security: {
      heading: "Всё под вашим контролем",
      items: [
        {
          title: "Свой браузер",
          body: "Боты работают в своём браузере на отдельном компьютере и спрашивают, прежде чем использовать ваш.",
        },
        {
          title: "Пароли скрыты",
          body: "Сохранённые пароли и номера карт вводятся без показа ИИ.",
        },
        {
          title: "Важное одобряете вы",
          body: "Выберите, какие действия ждут вашего согласия, например отправка письма или оплата.",
        },
      ],
    },
    testimonials: {
      heading: "Людям нравится",
      pause: "Пауза",
      play: "Воспроизвести",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "Частые вопросы",
      items: [
        {
          question: "Можно ли использовать подписку Claude Pro/Max или ChatGPT Plus/Pro?",
          answer:
            "Да. В настройках моделей Rakazo войдите с тарифом Claude Pro или Max либо с подходящим тарифом ChatGPT. Можно также подключить API-ключ. Подробности см. на странице Model subscriptions в документации.",
        },
        {
          question: "Можно ли запустить локальную модель?",
          answer:
            "Да. Направьте бота на локальный OpenAI-совместимый сервер, например Ollama или LM Studio. Каждый бот может использовать свою модель.",
        },
        {
          question: "Что входит в облачный тариф?",
          answer:
            "Облачный компьютер и месячный запас компьютеро-часов, который растёт вместе с тарифом, и до 5 компьютеров одновременно. Платы за превышение нет.",
        },
      ],
    },
    openSource: {
      heading: "Открытый исходный код",
      copy: "Apache-2.0, бесплатно и для коммерческого использования. Запускайте, меняйте, настраивайте под себя.",
      starOnGithub: "Поставить звезду на GitHub",
      readTheDocs: "Читать документацию",
      cloudTitle: "Облако",
    },
    cta: {
      heading: "Познакомьтесь с первым ботом",
      copy: "Передайте ему следующую задачу.",
      openSourceValue: "Открытый код",
      selfHostValue: "Свой сервер",
      stats: [
        { value: "stars", label: "Звёзды на GitHub" },
        { value: "license", label: "Лицензия" },
        { value: "openSource", label: "Все функции бесплатно" },
        { value: "selfHost", label: "Ваш компьютер" },
      ],
    },
    footer: {
      navLabel: "Нижнее меню",
      languagesLabel: "Язык",
      links: {
        docs: "Документация",
        product: "Продукт",
        changelog: "Журнал изменений",
        submitPlugin: "Предложить плагин",
        enterprise: "Для бизнеса",
        alternatives: "Альтернативы",
        marketplaces: "Маркетплейсы",
        resources: "Ресурсы",
        sandboxes: "Песочницы",
        integrationPlatforms: "Платформы интеграций",
        voiceProviders: "Голосовые провайдеры",
        costCalculator: "Калькулятор стоимости ИИ-агента",
        all: "Все",
        about: "О нас",
        brand: "Бренд",
        affiliates: "Партнёрская программа",
        support: "Поддержка",
        privacy: "Конфиденциальность",
        terms: "Условия",
        company: "Компания",
        blog: "Блог",
        download: "Скачать",
      },
    },
  },
  tr: {
    title: "Rakazo | Açık kaynaklı Grok Bot alternatifi",
    description:
      "Rakazo, açık kaynaklı Grok Bot alternatifidir. Her yapay zekâ botuna bir iş verin. Kendi bilgisayarında çalışır, öğrendiklerini hatırlar ve seçtiğiniz modeli kullanır.",
    ogImageAlt:
      "Rakazo. Gerçekten size ait yapay zekâ ekip arkadaşları. Sizin anahtarlarınız, sizin modeliniz, sizin makineniz.",
    availableLanguage: "Turkish",
    skipToContent: "İçeriğe geç",
    nav: {
      home: "Rakazo ana sayfa",
      primary: "Ana menü",
      menu: "Menü",
      docs: "Belgeler",
      integrations: "Entegrasyonlar",
      pricing: "Fiyatlar",
      github: "GitHub",
      getStarted: "Başlayın",
      openInNewTab: "Yeni sekmede aç",
      copyWordmark: "Yazı logosunu SVG olarak kopyala",
      brandKit: "Marka kiti",
    },
    hero: {
      eyebrow: "Açık kaynak",
      heading: "Gerçekten size ait, açık kaynaklı Grok Bot alternatifi",
      lead: "Yapay zekâ bot ekibiniz. Kendi bilgisayarlarında çalışır, nasıl çalıştığınızı öğrenir ve siz yokken de devam ederler.",
      getStarted: "Başlayın",
      download: {
        mac: "macOS için indir",
        windows: "Windows için indir",
        linux: "Linux için indir",
        ios: "iOS için indir",
        android: "Android için indir",
      },
      viewOnGithub: "GitHub'da görüntüle",
      setupWithAgent: "Ajanınızla kurun",
      copiedForAgent: "Ajanınız için kopyalandı",
      copyFailed: "Kopyalanamadı. Tekrar deneyin.",
      usedBy:
        "Aralarında şu şirketlerden kişilerin de olduğu 13.000'den fazla profesyonele katılın:",
    },
    selfHost: {
      heading: "Kendi sunucunuzda",
      copy: "Rakazo'yu kendi bilgisayarınızda veya sunucunuzda, istediğiniz modelle çalıştırın.",
      worksWith: "Şunlarla çalışır",
      mock: {
        weekdays: "Hafta içi 9:00'da",
        approval: "Onay gerekli",
        approve: "Onayla",
        deny: "Reddet",
      },
      features: [
        { title: "Sizin modeliniz", body: "Her bot için farklı bir model seçin." },
        { title: "Zamanlanmış çalışma", body: "Bilgisayarınız kapalıyken bile çalışır." },
        {
          title: "Sınırları siz belirlersiniz",
          body: "Hangi işlemlerin onayınızı gerektirdiğine karar verin.",
        },
      ],
    },
    platforms: {
      heading: "Nerede olursanız olun",
      web: "Web",
      desktop: "Masaüstü",
      mobile: "Mobil",
    },
    roster: {
      heading: "Her bota bir iş verin",
      copy: "Bir şablonla başlayın. Size göre uyarlayın.",
      bots: TR_ROSTER,
    },
    channels: {
      heading: "Onlara her yerden yazın",
      copy: "Herhangi bir ekip arkadaşınız gibi Slack'te bir botu etiketleyin veya Teams'te ona yazın. Soru sorun ya da iş verin.",
      mock: {
        ask: "bugün kimin takibe ihtiyacı var?",
        reply: "Bu hafta üç potansiyel müşteriden ses çıkmadı. Taslaklar başlıkta.",
      },
    },
    features: {
      heading: "Sohbetten fazlası",
      items: {
        triggers: {
          title: "Botlar inisiyatif alır",
          body: "Bir zamanlamayla ya da bir şey değiştiğinde başlar, işi birbirine devreder ve size ihtiyaç duyduklarında haber verirler.",
        },
        computer: {
          title: "Her botun bir bilgisayarı var",
          body: "Bir kez oturum açın, sitelerinizi sizin gibi kullansın.",
        },
        call: {
          title: "Toplantılarınıza bir bot davet edin",
          body: "Zoom, Google Meet veya Teams'e katılır ve transkript tutar. Ne karar verildiğini ona sorun.",
        },
        memory: {
          title: "Botlar zamanla daha akıllı olur",
          body: "Öğrendiklerini hatırlar ve ekiple paylaşırlar.",
        },
        teach: {
          title: "Bir bota nasıl yapıldığını gösterin",
          body: "Bir görevi onun bilgisayarında bir kez yapın, adımları beceri olarak kaydetsin.",
        },
        apps: {
          title: "Uygulamalarınızda çalışır",
          body: "Gmail, GitHub, Notion ve herhangi bir MCP sunucusunu bağlayın.",
        },
      },
      mock: {
        calling: "Aranıyor…",
        memory: "Hafıza",
        memoryNotes: ["Kısa yanıtları tercih eder", "Acme mart ayında yeniliyor"],
        triggers: ["Hafta içi 9:00'da", "Yeni GitHub issue'su", "Webhook"],
        recording: "Kaydediliyor",
        skillSaved: "Beceri olarak kaydedildi",
        signedIn: "Oturum açıldı",
      },
    },
    security: {
      heading: "Kontrol sizde",
      items: [
        {
          title: "Kendi tarayıcısı",
          body: "Botlar ayrı bir bilgisayarda kendi tarayıcılarıyla çalışır ve sizinkini kullanmadan önce sorar.",
        },
        {
          title: "Şifreler gizli kalır",
          body: "Kayıtlı şifreler ve kart numaraları yapay zekâya gösterilmeden girilir.",
        },
        {
          title: "Önemli olanı siz onaylarsınız",
          body: "E-posta göndermek veya ödeme yapmak gibi hangi işlemlerin onayınızı bekleyeceğini seçin.",
        },
      ],
    },
    testimonials: {
      heading: "Kullanıcılar bayılıyor",
      pause: "Duraklat",
      play: "Oynat",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "SSS",
      items: [
        {
          question: "Claude Pro/Max veya ChatGPT Plus/Pro aboneliğimi kullanabilir miyim?",
          answer:
            "Evet. Rakazo'nun model ayarlarında Claude Pro veya Max planınızla ya da uygun bir ChatGPT planıyla giriş yapın. Bir API anahtarı da bağlayabilirsiniz. Ayrıntılar için belgelerdeki Model subscriptions sayfasına bakın.",
        },
        {
          question: "Yerel bir model çalıştırabilir miyim?",
          answer:
            "Evet. Bir botu Ollama veya LM Studio gibi yerel bir OpenAI uyumlu sunucuya yönlendirin. Her bot farklı bir model kullanabilir.",
        },
        {
          question: "Barındırılan plana neler dahil?",
          answer:
            "Bir bulut bilgisayar ve planınızla birlikte artan aylık bilgisayar saati hakkı; aynı anda en fazla 5 bilgisayar çalışabilir. Aşım ücreti yok.",
        },
      ],
    },
    openSource: {
      heading: "Açık kaynak",
      copy: "Apache-2.0, ticari kullanım için de ücretsiz. Çalıştırın, değiştirin, size göre uyarlayın.",
      starOnGithub: "GitHub'da yıldız verin",
      readTheDocs: "Belgeleri okuyun",
      cloudTitle: "Bulut",
    },
    cta: {
      heading: "İlk botunuzla tanışın",
      copy: "Sıradaki görevinizi devredin.",
      openSourceValue: "Açık kaynak",
      selfHostValue: "Kendi sunucunuz",
      stats: [
        { value: "stars", label: "GitHub yıldızı" },
        { value: "license", label: "Lisans" },
        { value: "openSource", label: "Tüm özellikler ücretsiz" },
        { value: "selfHost", label: "Sizin makineniz" },
      ],
    },
    footer: {
      navLabel: "Alt bilgi",
      languagesLabel: "Dil",
      links: {
        docs: "Belgeler",
        product: "Ürün",
        changelog: "Değişiklik günlüğü",
        submitPlugin: "Eklenti gönder",
        enterprise: "Kurumsal",
        alternatives: "Alternatifler",
        marketplaces: "Pazar yerleri",
        resources: "Kaynaklar",
        sandboxes: "Sandbox'lar",
        integrationPlatforms: "Entegrasyon platformları",
        voiceProviders: "Ses sağlayıcıları",
        costCalculator: "Yapay zekâ ajanı maliyet hesaplayıcı",
        all: "Tümü",
        about: "Hakkımızda",
        brand: "Marka",
        affiliates: "Ortaklık programı",
        support: "Destek",
        privacy: "Gizlilik",
        terms: "Koşullar",
        company: "Şirket",
        blog: "Blog",
        download: "İndir",
      },
    },
  },
  he: {
    title: "Rakazo | חלופת קוד פתוח ל-Grok Bot",
    description:
      "Rakazo היא חלופת קוד פתוח ל-Grok Bot. נותנים לכל בוט AI משימה. הוא עובד על מחשב משלו, זוכר מה שלמד ורץ על המודל שבחרת.",
    ogImageAlt: "Rakazo. עמיתי AI ששייכים לך באמת. המפתחות שלך, המודל שלך, המכונה שלך.",
    availableLanguage: "Hebrew",
    skipToContent: "דילוג לתוכן",
    nav: {
      home: "דף הבית של Rakazo",
      primary: "ניווט ראשי",
      menu: "תפריט",
      docs: "תיעוד",
      integrations: "אינטגרציות",
      pricing: "מחירים",
      github: "GitHub",
      getStarted: "להתחיל",
      openInNewTab: "פתיחה בכרטיסייה חדשה",
      copyWordmark: "העתקת הלוגו הטקסטואלי כ-SVG",
      brandKit: "ערכת מותג",
    },
    hero: {
      eyebrow: "קוד פתוח",
      heading: "חלופת הקוד הפתוח ל-Grok Bot ששייכת לך באמת",
      lead: "צוות בוטי ה-AI שלך. הם עובדים על מחשבים משלהם, לומדים איך אתה עובד וממשיכים גם כשאתה לא שם.",
      getStarted: "להתחיל",
      download: {
        mac: "הורדה ל-macOS",
        windows: "הורדה ל-Windows",
        linux: "הורדה ל-Linux",
        ios: "הורדה ל-iOS",
        android: "הורדה ל-Android",
      },
      viewOnGithub: "צפייה ב-GitHub",
      setupWithAgent: "הגדרה עם הסוכן שלך",
      copiedForAgent: "הועתק עבור הסוכן שלך",
      copyFailed: "ההעתקה נכשלה. אפשר לנסות שוב.",
      usedBy: "הצטרפו ליותר מ-13,000 אנשי מקצוע, כולל אנשים מ:",
    },
    selfHost: {
      heading: "באירוח עצמי",
      copy: "מריצים את Rakazo על המחשב או השרת שלך, עם כל מודל.",
      worksWith: "עובד עם",
      mock: {
        weekdays: "שני עד שישי ב-9:00",
        approval: "נדרש אישור",
        approve: "אישור",
        deny: "דחייה",
      },
      features: [
        { title: "המודל שלך", body: "אפשר לבחור מודל אחר לכל בוט." },
        { title: "עבודה לפי לוח זמנים", body: "ממשיך לעבוד גם כשהמחשב שלך כבוי." },
        { title: "הגבולות בידיים שלך", body: "קובעים אילו פעולות דורשות את האישור שלך." },
      ],
    },
    platforms: {
      heading: "בכל מקום",
      web: "ווב",
      desktop: "דסקטופ",
      mobile: "מובייל",
    },
    roster: {
      heading: "לכל בוט תפקיד משלו",
      copy: "מתחילים מתבנית ומתאימים אותה.",
      bots: HE_ROSTER,
    },
    channels: {
      heading: "שולחים להם הודעה מכל מקום",
      copy: "מתייגים בוט ב-Slack או כותבים לו ב-Teams, כמו לכל חבר צוות. שואלים אותו שאלות או מעבירים לו עבודה.",
      mock: { ask: "למי צריך לחזור היום?", reply: "שלושה לידים השתתקו השבוע. הטיוטות בשרשור." },
    },
    features: {
      heading: "יותר מצ'אט",
      items: {
        triggers: {
          title: "הבוטים לוקחים יוזמה",
          body: "הם מתחילים לפי לוח זמנים או כשמשהו משתנה, מעבירים עבודה זה לזה ופונים אליך כשהם צריכים אותך.",
        },
        computer: {
          title: "לכל בוט יש מחשב",
          body: "מחברים אותו פעם אחת, והוא משתמש באתרים שלך כמו שאתה היית משתמש.",
        },
        call: {
          title: "מזמינים בוט לפגישות",
          body: "הוא מצטרף ל-Zoom, ל-Google Meet או ל-Teams ושומר תמלול. אפשר לשאול אותו מה הוחלט.",
        },
        memory: {
          title: "הבוטים נעשים חכמים יותר עם הזמן",
          body: "הם זוכרים מה שלמדו ומשתפים את זה עם הצוות.",
        },
        teach: {
          title: "מראים לבוט איך עושים את זה",
          body: "מבצעים משימה פעם אחת במחשב שלו, והוא שומר את השלבים כמיומנות.",
        },
        apps: {
          title: "עובד באפליקציות שלך",
          body: "אפשר לחבר את Gmail, GitHub, Notion וכל שרת MCP.",
        },
      },
      mock: {
        calling: "מתקשר…",
        memory: "זיכרון",
        memoryNotes: ["מעדיף תשובות קצרות", "Acme מחדשת במרץ"],
        triggers: ["שני עד שישי ב-9:00", "Issue חדש ב-GitHub", "Webhook"],
        recording: "מקליט",
        skillSaved: "נשמר כמיומנות",
        signedIn: "מחובר",
      },
    },
    security: {
      heading: "השליטה בידיים שלך",
      items: [
        {
          title: "דפדפן משלו",
          body: "הבוטים עובדים בדפדפן משלהם במחשב נפרד, ושואלים לפני שהם משתמשים במחשב שלך.",
        },
        {
          title: "הסיסמאות נשארות מוסתרות",
          body: "סיסמאות ומספרי כרטיס שמורים מוקלדים בלי להציג אותם ל-AI.",
        },
        {
          title: "מה שחשוב מחכה לאישור שלך",
          body: "בוחרים אילו פעולות מחכות לאישור שלך, כמו שליחת מייל או תשלום.",
        },
      ],
    },
    testimonials: {
      heading: "אנשים אוהבים את זה",
      pause: "השהיה",
      play: "הפעלה",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "שאלות נפוצות",
      items: [
        {
          question: "אפשר להשתמש במנוי Claude Pro/Max או ChatGPT Plus/Pro שלי?",
          answer:
            "כן. בהגדרות המודלים של Rakazo, התחברו עם תוכנית Claude Pro או Max, או עם תוכנית ChatGPT מתאימה. אפשר גם לחבר מפתח API. לפרטים, ראו את Model subscriptions בתיעוד.",
        },
        {
          question: "אפשר להריץ מודל מקומי?",
          answer:
            "כן. מכוונים בוט לשרת מקומי תואם OpenAI כמו Ollama או LM Studio. כל בוט יכול להשתמש במודל אחר.",
        },
        {
          question: "מה כולל המסלול המנוהל?",
          answer:
            "מחשב ענן ומכסה חודשית של שעות מחשב שגדלה עם המסלול שלך, עם עד 5 מחשבים שרצים במקביל. אין חיובים על חריגה.",
        },
      ],
    },
    openSource: {
      heading: "קוד פתוח",
      copy: "Apache-2.0, חינם גם לשימוש מסחרי. אפשר להריץ, לשנות ולהתאים לעצמך.",
      starOnGithub: "סימון בכוכב ב-GitHub",
      readTheDocs: "לקריאת התיעוד",
      cloudTitle: "ענן",
    },
    cta: {
      heading: "הכירו את הבוט הראשון שלכם",
      copy: "העבירו לו את המשימה הבאה.",
      openSourceValue: "קוד פתוח",
      selfHostValue: "אירוח עצמי",
      stats: [
        { value: "stars", label: "כוכבים ב-GitHub" },
        { value: "license", label: "רישיון" },
        { value: "openSource", label: "כל הפיצ׳רים, בחינם" },
        { value: "selfHost", label: "המכונה שלך" },
      ],
    },
    footer: {
      navLabel: "כותרת תחתונה",
      languagesLabel: "שפה",
      links: {
        docs: "תיעוד",
        product: "מוצר",
        changelog: "יומן שינויים",
        submitPlugin: "הגשת תוסף",
        enterprise: "ארגונים",
        alternatives: "חלופות",
        marketplaces: "זירות מסחר",
        resources: "משאבים",
        sandboxes: "ארגזי חול",
        integrationPlatforms: "פלטפורמות אינטגרציה",
        voiceProviders: "ספקי קול",
        costCalculator: "מחשבון עלויות לסוכן AI",
        all: "הכול",
        about: "אודות",
        brand: "מותג",
        affiliates: "תוכנית שותפים",
        support: "תמיכה",
        privacy: "פרטיות",
        terms: "תנאים",
        company: "חברה",
        blog: "בלוג",
        download: "הורדה",
      },
    },
  },
  hi: {
    title: "Rakazo | Grok Bot का ओपन सोर्स विकल्प",
    description:
      "Rakazo, Grok Bot का ओपन सोर्स विकल्प है। हर AI बॉट को एक काम दें। वह अपने कंप्यूटर पर काम करता है, जो सीखता है उसे याद रखता है, और आपके चुने हुए मॉडल पर चलता है।",
    ogImageAlt: "Rakazo. ऐसे AI साथी जो सच में आपके अपने हैं। आपकी कुंजियाँ, आपका मॉडल, आपकी मशीन।",
    availableLanguage: "Hindi",
    skipToContent: "सामग्री पर जाएं",
    nav: {
      home: "Rakazo होम",
      primary: "मुख्य नेविगेशन",
      menu: "मेनू",
      docs: "दस्तावेज़",
      integrations: "इंटीग्रेशन",
      pricing: "मूल्य",
      github: "GitHub",
      getStarted: "शुरू करें",
      openInNewTab: "नए टैब में खोलें",
      copyWordmark: "वर्डमार्क को SVG के रूप में कॉपी करें",
      brandKit: "ब्रांड किट",
    },
    hero: {
      eyebrow: "ओपन सोर्स",
      heading: "Grok Bot का ओपन सोर्स विकल्प, जो सच में आपका अपना है",
      lead: "AI बॉट्स की आपकी टीम। वे अपने कंप्यूटर पर काम करते हैं, सीखते हैं कि आप कैसे काम करते हैं, और आपके न होने पर भी काम जारी रखते हैं।",
      getStarted: "शुरू करें",
      download: {
        mac: "macOS के लिए डाउनलोड करें",
        windows: "Windows के लिए डाउनलोड करें",
        linux: "Linux के लिए डाउनलोड करें",
        ios: "iOS के लिए डाउनलोड करें",
        android: "Android के लिए डाउनलोड करें",
      },
      viewOnGithub: "GitHub पर देखें",
      setupWithAgent: "अपने एजेंट से सेट अप करें",
      copiedForAgent: "आपके एजेंट के लिए कॉपी किया गया",
      copyFailed: "कॉपी नहीं हो सका। फिर से कोशिश करें।",
      usedBy: "13,000+ पेशेवरों से जुड़ें, जिनमें इन कंपनियों के लोग भी हैं:",
    },
    selfHost: {
      heading: "सेल्फ़-होस्टेड",
      copy: "Rakazo को अपने कंप्यूटर या सर्वर पर, किसी भी मॉडल के साथ चलाएँ।",
      worksWith: "इनके साथ काम करता है",
      mock: {
        weekdays: "कार्यदिवस, 9:00 बजे",
        approval: "अनुमोदन ज़रूरी",
        approve: "अनुमोदित करें",
        deny: "अस्वीकार करें",
      },
      features: [
        { title: "आपका मॉडल", body: "हर बॉट के लिए अलग मॉडल चुनें।" },
        { title: "शेड्यूल पर काम", body: "आपका कंप्यूटर बंद होने पर भी काम चलता रहता है।" },
        { title: "सीमाएं आप तय करें", body: "तय करें कि किन कार्रवाइयों के लिए आपका अनुमोदन चाहिए।" },
      ],
    },
    platforms: {
      heading: "आप जहां भी हों",
      web: "वेब",
      desktop: "डेस्कटॉप",
      mobile: "मोबाइल",
    },
    roster: {
      heading: "हर बॉट को एक काम दें",
      copy: "किसी टेम्पलेट से शुरू करें। उसे अपने हिसाब से बनाएं।",
      bots: HI_ROSTER,
    },
    channels: {
      heading: "कहीं से भी मैसेज करें",
      copy: "किसी भी टीम साथी की तरह Slack में बॉट को मेंशन करें या Teams में उसे मैसेज भेजें। सवाल पूछें या काम सौंपें।",
      mock: {
        ask: "आज किसे फ़ॉलो-अप चाहिए?",
        reply: "इस हफ़्ते तीन लीड्स ने जवाब देना बंद कर दिया। ड्राफ़्ट थ्रेड में हैं।",
      },
    },
    features: {
      heading: "चैट से कहीं ज़्यादा",
      items: {
        triggers: {
          title: "बॉट्स खुद पहल करते हैं",
          body: "वे शेड्यूल पर या किसी बदलाव पर शुरू होते हैं, एक-दूसरे को काम सौंपते हैं, और ज़रूरत पड़ने पर आपसे पूछते हैं।",
        },
        computer: {
          title: "हर बॉट के पास एक कंप्यूटर है",
          body: "एक बार साइन इन कराएं, फिर वह आपकी साइट्स वैसे ही इस्तेमाल करेगा जैसे आप करते हैं।",
        },
        call: {
          title: "बॉट को अपनी मीटिंग्स में बुलाएं",
          body: "वह Zoom, Google Meet या Teams में शामिल होकर ट्रांसक्रिप्ट रखता है। पूछें कि क्या तय हुआ।",
        },
        memory: {
          title: "बॉट्स समय के साथ और समझदार होते हैं",
          body: "वे जो सीखते हैं उसे याद रखते हैं और टीम के साथ साझा करते हैं।",
        },
        teach: {
          title: "बॉट को दिखाएं कि काम कैसे होता है",
          body: "उसके कंप्यूटर पर एक बार काम करके दिखाएं, वह स्टेप्स को स्किल के रूप में सहेज लेता है।",
        },
        apps: {
          title: "आपके ऐप्स में काम करता है",
          body: "Gmail, GitHub, Notion और किसी भी MCP सर्वर से कनेक्ट करें।",
        },
      },
      mock: {
        calling: "कॉल हो रही है…",
        memory: "मेमोरी",
        memoryNotes: ["छोटे जवाब पसंद हैं", "Acme का रिन्यूअल मार्च में है"],
        triggers: ["कार्यदिवस, 9:00 बजे", "नया GitHub issue", "Webhook"],
        recording: "रिकॉर्डिंग",
        skillSaved: "स्किल के रूप में सहेजा गया",
        signedIn: "साइन इन है",
      },
    },
    security: {
      heading: "कंट्रोल आपके हाथ में",
      items: [
        {
          title: "अपना ब्राउज़र",
          body: "बॉट्स अलग कंप्यूटर पर अपने ब्राउज़र में काम करते हैं, और आपका कंप्यूटर इस्तेमाल करने से पहले पूछते हैं।",
        },
        { title: "पासवर्ड छिपे रहते हैं", body: "सहेजे गए पासवर्ड और कार्ड नंबर AI को दिखाए बिना भरे जाते हैं।" },
        {
          title: "ज़रूरी काम आप मंज़ूर करें",
          body: "चुनें कि कौन-से काम आपकी मंज़ूरी का इंतज़ार करें, जैसे ईमेल भेजना या भुगतान करना।",
        },
      ],
    },
    testimonials: {
      heading: "लोगों को यह पसंद है",
      pause: "रोकें",
      play: "चलाएं",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "अक्सर पूछे जाने वाले सवाल",
      items: [
        {
          question: "क्या मेरा Claude Pro/Max या ChatGPT Plus/Pro सब्सक्रिप्शन इस्तेमाल हो सकता है?",
          answer:
            "हाँ। Rakazo की मॉडल सेटिंग्स में अपने Claude Pro या Max प्लान, या किसी योग्य ChatGPT प्लान से साइन इन करें। आप API कुंजी भी जोड़ सकते हैं। विवरण के लिए डॉक्स में Model subscriptions देखें।",
        },
        {
          question: "क्या लोकल मॉडल चलाया जा सकता है?",
          answer:
            "हाँ। बॉट को Ollama या LM Studio जैसे किसी लोकल OpenAI-संगत सर्वर से जोड़ें। हर बॉट अलग मॉडल इस्तेमाल कर सकता है।",
        },
        {
          question: "होस्टेड प्लान में क्या शामिल है?",
          answer:
            "एक क्लाउड कंप्यूटर और हर महीने कंप्यूटर-घंटों का कोटा, जो आपके प्लान के साथ बढ़ता है, और एक साथ 5 कंप्यूटर तक चल सकते हैं। कोई ओवरेज शुल्क नहीं है।",
        },
      ],
    },
    openSource: {
      heading: "ओपन सोर्स",
      copy: "Apache-2.0, व्यावसायिक उपयोग के लिए भी मुफ़्त। इसे चलाएं, बदलें, अपने हिसाब से बनाएं।",
      starOnGithub: "GitHub पर स्टार करें",
      readTheDocs: "दस्तावेज़ पढ़ें",
      cloudTitle: "क्लाउड",
    },
    cta: {
      heading: "अपने पहले बॉट से मिलें",
      copy: "अपना अगला काम सौंप दें।",
      openSourceValue: "ओपन सोर्स",
      selfHostValue: "सेल्फ़-होस्ट",
      stats: [
        { value: "stars", label: "GitHub स्टार्स" },
        { value: "license", label: "लाइसेंस" },
        { value: "openSource", label: "सभी फ़ीचर, मुफ़्त" },
        { value: "selfHost", label: "आपकी मशीन" },
      ],
    },
    footer: {
      navLabel: "फ़ुटर",
      languagesLabel: "भाषा",
      links: {
        docs: "दस्तावेज़",
        product: "प्रोडक्ट",
        changelog: "चेंजलॉग",
        submitPlugin: "प्लगइन सबमिट करें",
        enterprise: "एंटरप्राइज़",
        alternatives: "विकल्प",
        marketplaces: "मार्केटप्लेस",
        resources: "संसाधन",
        sandboxes: "सैंडबॉक्स",
        integrationPlatforms: "इंटीग्रेशन प्लेटफ़ॉर्म",
        voiceProviders: "वॉइस प्रदाता",
        costCalculator: "AI एजेंट लागत कैलकुलेटर",
        all: "सभी",
        about: "हमारे बारे में",
        brand: "ब्रांड",
        affiliates: "एफ़िलिएट प्रोग्राम",
        support: "सहायता",
        privacy: "गोपनीयता",
        terms: "शर्तें",
        company: "कंपनी",
        blog: "ब्लॉग",
        download: "डाउनलोड",
      },
    },
  },
  "zh-tw": {
    title: "Rakazo | 開源 Grok Bot 替代方案",
    description:
      "Rakazo 是開源的 Grok Bot 替代方案。給每個 AI 機器人一份工作。它在自己的電腦上工作，記住學到的東西，並使用你選擇的模型。",
    ogImageAlt: "Rakazo：真正屬於你的 AI 隊友。金鑰、模型、機器，全都屬於你。",
    availableLanguage: "Chinese (Traditional)",
    skipToContent: "跳至主要內容",
    nav: {
      home: "Rakazo 首頁",
      primary: "主要導覽",
      menu: "選單",
      docs: "說明文件",
      integrations: "整合",
      pricing: "價格",
      github: "GitHub",
      getStarted: "開始使用",
      openInNewTab: "在新分頁中開啟",
      copyWordmark: "複製 SVG 格式文字標誌",
      brandKit: "品牌資源",
    },
    hero: {
      eyebrow: "開源",
      heading: "真正屬於你的開源 Grok Bot 替代方案",
      lead: "你的 AI 機器人團隊。它們在各自的電腦上工作，學會你的工作方式，你不在時也會繼續進行。",
      getStarted: "開始使用",
      download: {
        mac: "下載 macOS 版",
        windows: "下載 Windows 版",
        linux: "下載 Linux 版",
        ios: "下載 iOS 版",
        android: "下載 Android 版",
      },
      viewOnGithub: "在 GitHub 上查看",
      setupWithAgent: "用你的代理程式設定",
      copiedForAgent: "已為你的代理程式複製",
      copyFailed: "複製失敗，請重試。",
      usedBy: "加入 13,000+ 位專業人士，其中包括來自以下公司的人：",
    },
    selfHost: {
      heading: "自行託管",
      copy: "在你自己的電腦或伺服器上執行 Rakazo，模型由你選。",
      worksWith: "支援",
      mock: { weekdays: "工作日 9:00", approval: "需要核准", approve: "核准", deny: "拒絕" },
      features: [
        { title: "自選模型", body: "為每個機器人選擇不同的模型。" },
        { title: "依排程執行", body: "電腦關機時也照常工作。" },
        { title: "由你設定界線", body: "決定哪些動作需要你核准。" },
      ],
    },
    platforms: {
      heading: "隨時隨地",
      web: "網頁版",
      desktop: "桌面版",
      mobile: "行動版",
    },
    roster: {
      heading: "為每個機器人分配工作",
      copy: "從範本開始，調整成你要的樣子。",
      bots: ZH_TW_ROSTER,
    },
    channels: {
      heading: "隨處傳訊息",
      copy: "像對待同事一樣，在 Slack 中提及機器人，或在 Teams 傳訊息給它。向它提問，或把工作交給它。",
      mock: { ask: "今天該跟進誰？", reply: "這週有三個潛在客戶沒有回音。草稿已放在討論串裡。" },
    },
    features: {
      heading: "不只是聊天",
      items: {
        triggers: {
          title: "機器人主動出擊",
          body: "依排程或在情況變化時開始工作，彼此分派任務，需要你時會來找你。",
        },
        computer: {
          title: "每個機器人都有一台電腦",
          body: "登入一次，它就能像你一樣使用你的網站。",
        },
        call: {
          title: "邀請機器人參加會議",
          body: "它會加入 Zoom、Google Meet 或 Teams 並保存逐字稿。會後問它做了哪些決定。",
        },
        memory: {
          title: "機器人越用越聰明",
          body: "它們記住學到的東西，並與團隊分享。",
        },
        teach: {
          title: "示範給機器人看",
          body: "在它的電腦上做一次任務，它會把步驟存成技能。",
        },
        apps: {
          title: "在你的 App 裡工作",
          body: "連接 Gmail、GitHub、Notion 和任何 MCP 伺服器。",
        },
      },
      mock: {
        calling: "撥號中…",
        memory: "記憶",
        memoryNotes: ["偏好簡短回覆", "Acme 三月續約"],
        triggers: ["工作日 9:00", "新的 GitHub issue", "Webhook"],
        recording: "錄製中",
        skillSaved: "已存成技能",
        signedIn: "已登入",
      },
    },
    security: {
      heading: "一切由你掌控",
      items: [
        {
          title: "獨立的瀏覽器",
          body: "機器人在獨立電腦上用自己的瀏覽器工作，使用你的電腦前會先詢問你。",
        },
        { title: "密碼不會外露", body: "儲存的密碼和卡號會直接填入，不會顯示給 AI。" },
        { title: "重要動作由你核准", body: "選擇哪些動作要等你同意，例如寄出郵件或付款。" },
      ],
    },
    testimonials: {
      heading: "大家都愛用",
      pause: "暫停",
      play: "播放",
      items: TESTIMONIALS,
    },
    faq: {
      heading: "常見問題",
      items: [
        {
          question: "可以用我的 Claude Pro/Max 或 ChatGPT Plus/Pro 訂閱嗎？",
          answer:
            "可以。在 Rakazo 的模型設定中，以你的 Claude Pro 或 Max 方案，或符合資格的 ChatGPT 方案登入。你也可以連接 API 金鑰。詳情請見文件中的 Model subscriptions。",
        },
        {
          question: "可以執行本機模型嗎？",
          answer:
            "可以。將機器人指向 Ollama 或 LM Studio 等本機 OpenAI 相容伺服器。每個機器人都可以使用不同的模型。",
        },
        {
          question: "託管方案包含哪些內容？",
          answer:
            "一台雲端電腦，以及隨方案增加的每月電腦小時，最多同時執行 5 台電腦。沒有超額費用。",
        },
      ],
    },
    openSource: {
      heading: "開源",
      copy: "Apache-2.0，可免費商用。自由執行、修改，打造成你要的樣子。",
      starOnGithub: "在 GitHub 上加星號",
      readTheDocs: "閱讀說明文件",
      cloudTitle: "雲端",
    },
    cta: {
      heading: "認識你的第一個機器人",
      copy: "把下一項任務交給它。",
      openSourceValue: "開源",
      selfHostValue: "自行託管",
      stats: [
        { value: "stars", label: "GitHub 星號" },
        { value: "license", label: "授權" },
        { value: "openSource", label: "全部功能，免費使用" },
        { value: "selfHost", label: "你的機器" },
      ],
    },
    footer: {
      navLabel: "頁尾",
      languagesLabel: "語言",
      links: {
        docs: "說明文件",
        product: "產品",
        changelog: "更新紀錄",
        submitPlugin: "提交外掛",
        enterprise: "企業版",
        alternatives: "替代方案",
        marketplaces: "雲端市集",
        resources: "資源",
        sandboxes: "沙箱",
        integrationPlatforms: "整合平台",
        voiceProviders: "語音服務商",
        costCalculator: "AI 代理程式費用計算機",
        all: "全部",
        about: "關於我們",
        brand: "品牌",
        affiliates: "聯盟計畫",
        support: "支援",
        privacy: "隱私權",
        terms: "條款",
        company: "公司",
        blog: "部落格",
        download: "下載",
      },
    },
  },
};

export function getHomeCopy(locale: Locale): HomeCopy {
  return HOME_COPY[locale];
}
