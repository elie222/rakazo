import { Trans, useLingui } from "@lingui/react/macro";
import type { AgentSkill } from "@rakazo/contracts";
import { followStream, refreshQueriesAfterInFlight } from "@rakazo/core";
import { Button, Disclosure, SectionHeading, Spinner } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { ErrorNotice } from "../../components/ErrorNotice";
import { SkillImport } from "../../components/integrations/SkillImport";
import { queryClient, useSave, useSpaceQueries } from "../../lib/query/query";

import { errorDetails } from "../../lib/query/user-error";
import { AdminReviewPage } from "../plugins/AdminPluginsPage";

export function AdminSkillsPage() {
  const { t } = useLingui();
  return (
    <AdminReviewPage title={t`Shared skills`} back="/admin">
      <SharedSkills />
    </AdminReviewPage>
  );
}

function SharedSkills() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const shared = useQuery(queries.agentSkills.shared.queryOptions());
  const [removing, setRemoving] = useState<AgentSkill>();
  const subscribe = queries.notifications.subscribe.call;
  useEffect(
    () =>
      followStream(
        (signal) => subscribe(undefined, { signal }),
        (frame) => {
          if (frame.type === "capabilities" || frame.type === "preferences")
            void refreshQueriesAfterInFlight(queryClient, {
              queryKey:
                frame.type === "capabilities"
                  ? queries.agentSkills.shared.key()
                  : queries.agentSkills.stores.key(),
            });
        },
      ),
    [subscribe, queries],
  );
  const remove = useSave({
    save: (skillId: string, rpc) => rpc.agentSkills.unpublish({ skillId }),
    stale: [queries.agentSkills.key()],
    onSaved: () => setRemoving(undefined),
    failed: t`Could not unpublish skill.`,
  });
  return (
    <div className="space-y-6">
      <SkillImport
        action={t`Publish for everyone`}
        save={(rpc, content) => rpc.agentSkills.publish({ content })}
      />
      <section className="space-y-3 border-t pt-4">
        <SectionHeading as="h2" variant="label">
          <Trans>Available to everyone on this server</Trans>
        </SectionHeading>
        {shared.isPending ? (
          <Spinner />
        ) : shared.error ? (
          <ErrorNotice error={errorDetails(shared.error, t`Could not load shared skills.`)}>
            <Button variant="text" onClick={() => void shared.refetch()}>
              <Trans>Retry</Trans>
            </Button>
          </ErrorNotice>
        ) : null}
        {shared.data?.length === 0 ? (
          <p className="text-body-sm text-muted-foreground">
            <Trans>No published skills yet.</Trans>
          </p>
        ) : null}
        {shared.data?.map((skill) => (
          <Disclosure key={skill.id} summary={skill.name} className="break-words">
            <pre className="my-3 max-h-72 overflow-auto whitespace-pre-wrap rounded-md bg-muted p-3 text-body-sm">
              {skill.content}
            </pre>
            <Button variant="destructive-secondary" onClick={() => setRemoving(skill)}>
              <Trans>Unpublish</Trans>
            </Button>
          </Disclosure>
        ))}
      </section>
      {removing ? (
        <ConfirmDialog
          open
          onCancel={() => setRemoving(undefined)}
          title={t`Unpublish ${removing.name}?`}
          description={t`Everyone on this server will lose access to this shared skill.`}
          confirmLabel={t`Unpublish`}
          busy={remove.pending}
          onConfirm={() => remove.run(removing.id)}
        />
      ) : null}
    </div>
  );
}
