import { Redirect, useLocalSearchParams } from "expo-router";
import AllRoutines from "../../../components/screens/all-routines-screen";

/** The Routines tab. A link from before the tab, naming a bot, opens that bot's routines. */
export default function RoutinesTab() {
  const { botId, name } = useLocalSearchParams<{ botId?: string; name?: string }>();
  if (botId) return <Redirect href={{ pathname: "/bot-routines", params: { botId, name } }} />;
  return <AllRoutines />;
}
