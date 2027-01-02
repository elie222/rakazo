import { routineModels } from "@rakazo/i18n/routine-model";
import { useQuery } from "@tanstack/react-query";
import { useSpaceQueries } from "../query/query";
import { useMemberLimits } from "../spaces/space-policy";

export function useRoutineModelPicker(key: string) {
  const queries = useSpaceQueries();
  const credentials = useQuery(queries.models.credentials.queryOptions());
  const catalog = useQuery(queries.models.list.queryOptions());
  const me = useQuery(queries.me.queryOptions());
  const locked = useMemberLimits().model;
  const { models, thinking } = routineModels({
    me: me.data,
    credentials: credentials.data,
    catalog: catalog.data,
    locked,
  }).picker(key);
  return {
    locked,
    models: models.map((option) => ({
      value: option.key,
      label: option.label,
      disabled: "disabled" in option && option.disabled,
    })),
    thinking: thinking.map(({ key, label }) => ({ value: key, label })),
  };
}
