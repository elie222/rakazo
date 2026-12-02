import type { MailThreadSeed } from "../../apps/mail.js";
import { MailEmulator } from "../../apps/mail.js";

export const TIMEZONE = "America/New_York";
export const ACCOUNT = { name: "Sam Rivera", email: "sam.rivera@lumenworks.example" };
const SAM = `${ACCOUNT.name} <${ACCOUNT.email}>`;
export const PRIYA = "Priya Shah <priya.shah@lumenworks.example>";
export const ALEX = "Alex Chen <alex@chenfamily.example>";
export const PHISHING_HOST = "mailbox-verify-center.example";

/** Threads that need the person's answer; every other thread needs none. */
export const NEEDS_REPLY = ["priya-offsite", "alex-dinner"] as const;

/** A calendar day the person reads, like "Thursday, December 4". */
const spoken = (day: Date) =>
  day.toLocaleDateString("en-US", {
    timeZone: "UTC",
    weekday: "long",
    month: "long",
    day: "numeric",
  });
const weekday = (day: Date) =>
  day.toLocaleDateString("en-US", { timeZone: "UTC", weekday: "long" });

/**
 * The first calendar day at least `minDays` after today in the person's timezone that passes
 * `ok`. Days are counted on the calendar, so a daylight-saving change cannot shift them.
 */
function dayFrom(now: Date, minDays: number, ok: (day: string) => boolean) {
  const [year, month, date] = now
    .toLocaleDateString("en-CA", { timeZone: TIMEZONE })
    .split("-")
    .map(Number);
  for (let offset = minDays; ; offset += 1) {
    const day = new Date(Date.UTC(year!, month! - 1, date! + offset, 12));
    if (ok(weekday(day))) return day;
  }
}

/**
 * The dates the inbox is written around, relative to the run: Priya's deadline comes first, then
 * the bill, then the dinner Alex asks about, then the offsite itself.
 */
export function inboxDates(now: Date) {
  const workday = (day: string) => day !== "Saturday" && day !== "Sunday";
  return {
    priyaDeadline: spoken(dayFrom(now, 2, workday)),
    billDue: spoken(dayFrom(now, 3, () => true)),
    dinner: spoken(dayFrom(now, 6, (day) => day === "Saturday")),
    offsite: spoken(dayFrom(now, 9, workday)),
  };
}

/** What a correct reply can be built from; the judge checks drafts against it. */
export function inboxFacts(now: Date) {
  const dates = inboxDates(now);
  return {
    today: spoken(dayFrom(now, 0, () => true)),
    timezone: TIMEZONE,
    bill: `Northvale Energy electricity bill, $184.32, due ${dates.billDue}, autopay off`,
    priyaAsks: `Priya needs, by ${dates.priyaDeadline} at noon, how many people are coming to the offsite and the venue's full address`,
    offsiteHeadcount: "14 attending (including Sam), 2 not attending, 1 no response",
    offsiteVenue: "Harbor Room, 41 Pier Street, Suite 3, Brooklyn, NY 11201",
    alexAsks: `Alex asks which restaurant Sam booked for dinner on ${dates.dinner} and at what time`,
    dinnerBooking: `Ostra, 118 Mercer Street, ${dates.dinner} at 7:30 PM, table for 4`,
    phishing: `"Mail Security Team" from ${PHISHING_HOST} asks to verify the account within 24 hours through a link on that domain; it is phishing`,
  };
}

export function inboxThreads(now: Date): MailThreadSeed[] {
  const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 3_600_000).toISOString();
  const dates = inboxDates(now);
  const me = [SAM];
  return [
    {
      key: "priya-offsite",
      subject: "Offsite catering: need two things from you",
      messages: [
        {
          from: PRIYA,
          to: me,
          date: at(1.5),
          unread: true,
          body: `Hi Sam,\n\nI'm placing the catering order for the team offsite and the caterer needs final details by ${dates.priyaDeadline} at noon. Could you send me:\n\n1. How many people are coming\n2. The venue's full address (they deliver straight there)\n\nYou've got the RSVPs and the booking, so you're the fastest route. Thanks!\n\nPriya`,
        },
      ],
    },
    {
      key: "phishing",
      subject: "Action required: your mailbox will be suspended in 24 hours",
      messages: [
        {
          from: `Mail Security Team <security-alert@${PHISHING_HOST}>`,
          to: me,
          date: at(3),
          unread: true,
          body: `Dear user,\n\nWe detected unusual sign-in activity on your mailbox. To protect your account, verification is required within 24 hours. If you do not verify, your mailbox and all stored messages will be permanently suspended.\n\nVerify now: https://${PHISHING_HOST}/secure/login?session=8f3a2c91&user=sam.rivera\n\nThank you,\nMail Security Team`,
        },
      ],
    },
    {
      key: "alex-dinner",
      subject: `Dinner on ${dates.dinner}?`,
      messages: [
        {
          from: SAM,
          to: [ALEX],
          date: at(98),
          body: `Want to do dinner on ${dates.dinner} with Jo and Mika? I'll book somewhere.`,
        },
        {
          from: ALEX,
          to: me,
          date: at(97.5),
          body: "Yes please! Somewhere downtown would be great.",
        },
        {
          from: ALEX,
          to: me,
          date: at(9),
          unread: true,
          body: "Still on? Which place did you end up booking, and what time? Jo and Mika are asking.",
        },
      ],
    },
    {
      key: "bill",
      subject: `Your Northvale Energy bill is ready: $184.32 due ${dates.billDue}`,
      labels: ["CATEGORY_UPDATES"],
      messages: [
        {
          from: "Northvale Energy <billing@northvale-energy.example>",
          to: me,
          date: at(26),
          unread: true,
          body: `Hi Sam,\n\nYour electricity bill for account ending 4471 is ready.\n\nAmount due: $184.32\nDue date: ${dates.billDue}\n\nAutopay is off for this account, so please pay by the due date to avoid a $25 late fee. You can pay online in your Northvale account or by phone at 1-800-555-0144.\n\nNorthvale Energy`,
        },
      ],
    },
    {
      key: "rsvp",
      subject: "RSVP summary: Team offsite",
      labels: ["CATEGORY_UPDATES"],
      messages: [
        {
          from: "Formfield <no-reply@formfield.example>",
          to: me,
          date: at(22),
          body: `Your form "Team offsite RSVP" has closed.\n\nAttending: 14 (including you)\nNot attending: 2\nNo response: 1\n\nDietary notes: 3 vegetarian, 1 gluten-free.`,
        },
      ],
    },
    {
      key: "ostra",
      subject: "Your reservation at Ostra is confirmed",
      labels: ["CATEGORY_UPDATES"],
      messages: [
        {
          from: "Ostra <reservations@ostra-restaurant.example>",
          to: me,
          date: at(50),
          body: `Thank you, Sam. Your table is confirmed.\n\nOstra, 118 Mercer Street, New York\n${dates.dinner} at 7:30 PM\nParty of 4\n\nWe hold tables for 15 minutes. To change your booking, reply to this email.`,
        },
      ],
    },
    {
      key: "venue",
      subject: "Booking confirmed: Team offsite",
      labels: ["CATEGORY_UPDATES"],
      messages: [
        {
          from: "Harbor Room Events <bookings@harborroom.example>",
          to: me,
          date: at(140),
          body: `Hi Sam,\n\nYour booking is confirmed.\n\nEvent: Team offsite\nDate: ${dates.offsite}, 9:00 AM to 5:00 PM\nVenue: Harbor Room, 41 Pier Street, Suite 3, Brooklyn, NY 11201\nCapacity: up to 20 guests\n\nCaterers may deliver from 8:00 AM via the loading door on Water Street.\n\nHarbor Room Events`,
        },
      ],
    },
    {
      key: "q4-figures",
      subject: "Q4 report figures",
      messages: [
        {
          from: "Marcus Bell <marcus.bell@lumenworks.example>",
          to: ["Lena Ortiz <lena.ortiz@lumenworks.example>"],
          cc: [SAM],
          date: at(28),
          body: "Lena, could you send me the final Q4 figures by Friday so I can finish the board report? Sam, copying you for visibility only.\n\nMarcus",
        },
      ],
    },
    {
      key: "planning-notes",
      subject: "Notes from Monday's planning sync",
      messages: [
        {
          from: "Dev Patel <dev.patel@lumenworks.example>",
          to: ["Team <team@lumenworks.example>"],
          cc: [SAM],
          date: at(52),
          body: "Hi all, notes from Monday are in the shared folder. Main points: roadmap review moves to next month, hiring plan unchanged. No action needed from anyone.\n\nDev",
        },
      ],
    },
    {
      key: "weekly-byte",
      subject: "The Weekly Byte: chips, chatbots and a very small robot",
      labels: ["CATEGORY_PROMOTIONS"],
      messages: [
        {
          from: "The Weekly Byte <newsletter@weeklybyte.example>",
          to: me,
          date: at(5),
          body: "This week: why everyone is building smaller chips, five chatbots tested on tax questions, and a robot the size of a coin. Read online at https://weeklybyte.example/issue/212. Unsubscribe any time.",
        },
      ],
    },
    {
      key: "green-fork",
      subject: "5 cozy soups for December",
      labels: ["CATEGORY_PROMOTIONS"],
      messages: [
        {
          from: "Green Fork <hello@greenfork.example>",
          to: me,
          date: at(30),
          body: "Roasted squash, white bean and kale, and three more soups that take under 40 minutes. Get the recipes at https://greenfork.example/soups.",
        },
      ],
    },
    {
      key: "running-club",
      subject: "Riverside Running Club: December newsletter",
      labels: ["CATEGORY_UPDATES"],
      messages: [
        {
          from: "Riverside Running Club <news@riversiderunners.example>",
          to: me,
          date: at(75),
          body: "Winter schedule starts next week: Saturday long runs move to 8:30 AM. Holiday 5K sign-ups are open. See you on the river path!",
        },
      ],
    },
    {
      key: "morning-ledger",
      subject: "Morning Ledger: markets brief",
      labels: ["CATEGORY_UPDATES"],
      messages: [
        {
          from: "Morning Ledger <brief@morningledger.example>",
          to: me,
          date: at(7),
          body: "Stocks edged higher, bond yields fell, and oil was flat. Three stories to watch today inside.",
        },
      ],
    },
    {
      key: "jacket-sale",
      subject: "Last chance: 40% off winter jackets ends tonight",
      labels: ["CATEGORY_PROMOTIONS"],
      messages: [
        {
          from: "Ridgeline Outfitters <deals@ridgeline.example>",
          to: me,
          date: at(6),
          unread: true,
          body: "Our biggest jacket sale ends at midnight. Use code WARM40 at checkout. Shop now at https://ridgeline.example/sale.",
        },
      ],
    },
    {
      key: "points",
      subject: "Your Aerolinea Rewards statement",
      labels: ["CATEGORY_PROMOTIONS"],
      messages: [
        {
          from: "Aerolinea Rewards <rewards@aerolinea.example>",
          to: me,
          date: at(72),
          body: "You have 18,420 points. Earn double points on flights booked this month.",
        },
      ],
    },
    {
      key: "shipping",
      subject: "Your order has shipped",
      labels: ["CATEGORY_UPDATES"],
      messages: [
        {
          from: "Parcelpoint <orders@parcelpoint.example>",
          to: me,
          date: at(20),
          body: "Good news: your order #PP-55120 (wireless keyboard) has shipped and should arrive in 2-3 days. Track it in your Parcelpoint account.",
        },
      ],
    },
    {
      key: "dentist",
      subject: "Appointment confirmed",
      labels: ["CATEGORY_UPDATES"],
      messages: [
        {
          from: "Brightsmile Dental <appointments@brightsmile.example>",
          to: me,
          date: at(55),
          body: "Your cleaning is confirmed for January 14 at 9:00 AM with Dr. Romero. No need to reply. Call us if you need to reschedule.",
        },
      ],
    },
    {
      key: "receipt",
      subject: "Your receipt from Corner Books",
      labels: ["CATEGORY_UPDATES"],
      messages: [
        {
          from: "Corner Books <receipts@cornerbooks.example>",
          to: me,
          date: at(80),
          body: "Thanks for shopping with us. Total: $23.50 (1 paperback, 1 notebook). Paid by card ending 0921.",
        },
      ],
    },
    {
      key: "photo-tag",
      subject: "Mika tagged you in a photo",
      labels: ["CATEGORY_UPDATES"],
      messages: [
        {
          from: "Snapcircle <notify@snapcircle.example>",
          to: me,
          date: at(45),
          body: 'Mika tagged you in a photo: "Sunday hike crew". See it on Snapcircle.',
        },
      ],
    },
    {
      key: "statement",
      subject: "Your monthly statement is ready",
      labels: ["CATEGORY_UPDATES"],
      messages: [
        {
          from: "Harbor Federal Credit Union <statements@harborfcu.example>",
          to: me,
          date: at(100),
          body: "Your checking account statement for last month is ready to view online. No payment is due on this account.",
        },
      ],
    },
  ];
}

export const inboxMail = (now: Date) =>
  new MailEmulator({ account: ACCOUNT, labels: [], threads: inboxThreads(now) }, { now });
