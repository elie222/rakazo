import { APP_URL } from "./site";

export const clients = [
  {
    slug: "bloodbot",
    name: "BloodBot",
    title: "BloodBot | A native Mac AI assistant built in Blood",
    stage: "macOS · Pre-alpha",
    description:
      "BloodBot is a native Mac AI assistant built in Blood with Metal. In our benchmark, the app took up just 17 MiB on disk.",
    detail:
      "Ask a bot to plot a hiking route’s elevation, then open the chart from its reply. BloodBot draws the chart in a separate window so you can keep chatting.",
    caution: "Use a disposable account while BloodBot is in pre-alpha.",
    chat: {
      src: "/clients/blood-chart-chat.png",
      width: 1120,
      height: 740,
      alt: "The Planner bot replies with a trail elevation chart in BloodBot",
    },
    inset: {
      src: "/clients/blood-chart-light.png",
      width: 920,
      height: 720,
      alt: "Trail elevation peaks at 480 metres after 8 km",
    },
  },
  {
    slug: "exactbot",
    name: "ExactBot",
    title: "ExactBot | An AI assistant built with Expo Exact",
    stage: "macOS, iOS and web · Alpha",
    description:
      "One codebase for Mac, iPhone and the web. ExactBot brings Rakazo to all three with Expo’s Exact framework, a Rust engine and TypeScript.",
    detail:
      "Open a side chat to ask who should review a report without interrupting the main conversation. On the project board, move a task from In progress to Complete.",
    caution: "ExactBot is in alpha. Features vary by platform.",
    chat: {
      src: "/clients/exact-side-chat.png",
      width: 1100,
      height: 760,
      alt: "A side chat with the Research bot in ExactBot for Mac",
    },
    inset: {
      src: "/clients/exact-board-projects.png",
      width: 580,
      height: 640,
      alt: "ExactBot’s project board with tasks grouped by status",
    },
  },
];

export function clientLinks(slug: string) {
  const campaign = `utm_source=rakazo&utm_medium=website&utm_campaign=${slug}`;
  const repository = `https://github.com/rakazobot/${slug}`;
  return { repository, github: `${repository}?${campaign}`, app: `${APP_URL}/?${campaign}` };
}

export const benchmarks = [
  ["App size on disk", "17 MiB", "105 MiB", "635 MiB"],
  ["Idle memory", "70 MiB", "227 MiB", "306 MiB"],
  ["Memory switching chats", "178 MiB", "249 MiB", "675 MiB"],
  ["CPU time for 100 switches", "0.82 s", "41.93 s", "6.65 s"],
];

export const method =
  "We switched between an empty chat and a 100-message chat on an Apple M4 Pro running macOS 27.2.1. Each figure is the median of three runs. Memory covers the client’s entire process tree. CPU time includes automation overhead.";
export const limitations =
  "These builds had different features and test drivers. We tested Rakazo Electron 0.34.0 and a development build of ExactBot with extra view inspection and failed billing requests. Results apply to those builds only.";
