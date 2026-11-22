import App from "../App";
import { useAppSelector } from "../state/hooks";
import { translate } from "../i18n";
export default function SessionBootstrap() {
  const phase = useAppSelector((state) => state.persistence.phase);
  if (phase === "restoring")
    return (
      <div role="status" className="workspace-restore">
        {translate("Restoring workspace…")}
      </div>
    );
  return <App />;
}
