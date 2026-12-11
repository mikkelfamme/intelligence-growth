import { Suspense } from "react";
import { notFound } from "next/navigation";
import { Workspace } from "../../src/ui/workspace";
import { moduleNames } from "../../src/ui/nav";

export default async function ModulePage({ params }: { params: Promise<{ module: string }> }) {
  const { module } = await params;
  if (!moduleNames.some((name) => name === module)) notFound();
  return <Suspense fallback={<p className="loading-shell" role="status">Åbner arbejdsområdet…</p>}><Workspace module={module} /></Suspense>;
}
