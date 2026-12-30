import { collectFleetSnapshot } from "@/lib/metrics";
import { RelayDashboard } from "@/components/relay-dashboard";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const initialData = await collectFleetSnapshot();
  return <RelayDashboard initialData={initialData} />;
}
