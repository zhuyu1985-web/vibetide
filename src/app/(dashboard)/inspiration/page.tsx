import { getCurrentUserAndOrg } from "@/lib/dal/auth";
import {
  getInspirationTopics,
  getPlatformMonitors,
  getEditorialMeeting,
} from "@/lib/dal/hot-topics";
import { getUserSubscriptions } from "@/lib/dal/topic-subscriptions";
import { getTopicReadState } from "@/lib/dal/topic-reads";
import { getCalendarEvents } from "@/lib/dal/calendar-events";
import { updateLastViewedAt } from "@/lib/dal/topic-reads";
import { InspirationClient } from "./inspiration-client";

interface InspirationPageData {
  topics: Awaited<ReturnType<typeof getInspirationTopics>>;
  monitors: Awaited<ReturnType<typeof getPlatformMonitors>>;
  subscriptions: Awaited<ReturnType<typeof getUserSubscriptions>>;
  calendarEventsData: Awaited<ReturnType<typeof getCalendarEvents>>;
  lastViewedAt: string;
}

/**
 * 取这个页面需要的全部数据。
 * 单独放在组件外面：组件函数只负责渲染，里面读时钟会被 react-hooks/purity 报错。
 */
async function loadInspirationPageData(): Promise<InspirationPageData> {
  // Initialize with empty defaults
  let topics: InspirationPageData["topics"] = [];
  let monitors: InspirationPageData["monitors"] = [];
  let subscriptions: InspirationPageData["subscriptions"] = null;
  let calendarEventsData: InspirationPageData["calendarEventsData"] = [];
  let lastViewedAt = new Date().toISOString();

  try {
    const auth = await getCurrentUserAndOrg();
    if (auth) {
      const readState = await getTopicReadState(auth.userId, auth.organizationId);
      lastViewedAt = readState.lastViewedAt;

      [topics, monitors, subscriptions, calendarEventsData] = await Promise.all([
        getInspirationTopics(auth.organizationId, auth.userId),
        getPlatformMonitors(auth.organizationId),
        getUserSubscriptions(auth.userId, auth.organizationId),
        getCalendarEvents(
          auth.organizationId,
          new Date(),
          new Date(Date.now() + 30 * 24 * 60 * 60 * 1000)
        ),
      ]);

      // Update lastViewedAt (fire and forget — don't await)
      updateLastViewedAt(auth.userId, auth.organizationId);
    }
  } catch {
    // Gracefully degrade when DB is unavailable
  }

  return { topics, monitors, subscriptions, calendarEventsData, lastViewedAt };
}

export default async function InspirationPage() {
  const { topics, monitors, subscriptions, calendarEventsData, lastViewedAt } =
    await loadInspirationPageData();

  const meeting = getEditorialMeeting(topics, monitors, lastViewedAt);

  return (
    <InspirationClient
      topics={topics}
      monitors={monitors}
      meeting={meeting}
      subscriptions={subscriptions}
      calendarEvents={calendarEventsData}
      lastViewedAt={lastViewedAt}
    />
  );
}
