import { memo, Suspense, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { PAGE_PARAM, usePageSession } from "../../lib/pages/pages";
import { lazyComponent } from "../../lib/platform/preload-recovery";

const OpenPage = lazyComponent(() => import("./OpenPage").then((module) => module.default));

/** The page named in the URL, full screen over the chat with the chat's composer docked. */
export const PageViewHost = memo(function PageViewHost() {
  const [searchParams] = useSearchParams();
  const pageId = searchParams.get(PAGE_PARAM);
  const session = usePageSession();
  // A key per opening so no state outlives it; the closing page keeps its id to animate out.
  const [view, setView] = useState({ pageId, shownId: pageId, opening: pageId ? 1 : 0 });
  if (view.pageId !== pageId) {
    setView({
      pageId,
      shownId: pageId ?? view.shownId,
      opening: pageId ? view.opening + 1 : view.opening,
    });
  }
  return view.shownId && session ? (
    <Suspense fallback={null}>
      <OpenPage key={view.opening} pageId={pageId} shownId={view.shownId} session={session} />
    </Suspense>
  ) : null;
});
