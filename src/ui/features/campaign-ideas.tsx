"use client";

import Link from "next/link";
import { useState } from "react";
import { Archive, ArrowUpRight, Bookmark, FilePlus2, Search } from "lucide-react";
import { siteLandingPage, type CampaignIdea } from "../../domain/campaign-ideas";
import { dateText, request, type Data } from "../api";
import { Card, Fault, Loading } from "../primitives";
import { useWorkspace } from "../workspace";
import type { SavedCampaignIdea } from "./campaign-data";

export function CampaignIdeas({ opportunities, saved, selection, loading, reload, onDraft }: {
  opportunities: CampaignIdea[];
  saved: SavedCampaignIdea[];
  selection: Data;
  loading: boolean;
  reload: () => void;
  onDraft: (id: string, origin: HTMLElement) => void;
}) {
  const { href } = useWorkspace();
  const [pending, setPending] = useState<string>();
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState<Error>();
  const available = opportunities.filter((idea) => !saved.some((entry) => entry.data.idea.id === idea.id));

  async function change(idea: CampaignIdea, entry?: SavedCampaignIdea) {
    setError(undefined);
    setFeedback("");
    setPending(idea.id);
    try {
      await request("/campaigns/ideas", { method: "POST", body: entry ? { action: "remove", id: entry.id, version: entry.version } :
        { action: "save", ideaId: idea.id, scope: selection } });
      setFeedback(entry ? "Idéen er fjernet fra dine gemte idéer." : "Idéen er gemt.");
      reload();
    } catch (caught) {
      setError(caught instanceof Error ? caught : new Error("Idéen kunne ikke opdateres. Prøv igen."));
    } finally {
      setPending(undefined);
    }
  }

  function render(idea: CampaignIdea, entry?: SavedCampaignIdea) {
    const { evidence } = idea;
    const page = siteLandingPage(idea.page);
    const dates = evidence.from && evidence.to ? `${dateText(evidence.from)} – ${dateText(evidence.to)}`
      : evidence.from ? dateText(evidence.from) : "";
    const scope = dates ? ` · ${dates}` : "";
    return <li className="campaign-idea" key={idea.id}>
      <h4>{idea.title}</h4>
      <p className="campaign-idea-evidence"><strong>{evidence.source}{scope}{evidence.demo ? " · Demodata" : ""}{evidence.partial ? " · Udsnit af data" : ""}</strong>
        <span>{evidence.explanation}</span></p>
      <dl className="campaign-idea-brief">
        <div><dt>Budskab</dt><dd>{idea.message}</dd></div>
        <div><dt>Næste skridt</dt><dd>{idea.nextStep}</dd></div>
        <div><dt>Det kan du måle</dt><dd>{idea.measure}</dd></div>
      </dl>
      {page && <Link className="text-button campaign-idea-page" href={page} target="_blank" rel="noreferrer">Se landingssiden <ArrowUpRight size={14} aria-hidden /></Link>}
      {idea.seoCheckId && <Link className="text-button campaign-idea-page" href={href("/seo", { id: idea.seoCheckId, kind: "check" })}>Åbn sidetjekket <ArrowUpRight size={14} aria-hidden /></Link>}
      {idea.publicationPlanId && <Link className="text-button campaign-idea-page" href={href("/seo", { view: "publication", id: idea.publicationPlanId })}>Se den tidligere publiceringsplan <ArrowUpRight size={14} aria-hidden /></Link>}
      {idea.campaignId && <Link className="text-button campaign-idea-page" href={href("/campaigns", { id: idea.campaignId })}>Se kampagnen bag tallene <ArrowUpRight size={14} aria-hidden /></Link>}
      <div className="button-row campaign-idea-buttons">
        <button type="button" className="button small" onClick={(event) => onDraft(idea.id, event.currentTarget)}><FilePlus2 size={15} aria-hidden />Opret kladde</button>
        {idea.keyword && <Link className="button small" href={href("/keywords", { q: idea.keyword, page })}><Search size={15} aria-hidden />Undersøg søgeord</Link>}
        <button type="button" className={entry ? "text-button" : "button small"} disabled={loading || Boolean(pending)} onClick={() => void change(idea, entry)}>
          {entry ? <Archive size={15} aria-hidden /> : <Bookmark size={15} aria-hidden />}
          {pending === idea.id ? "Gemmer…" : entry ? "Fjern fra gemte" : "Gem idé"}
        </button>
      </div>
    </li>;
  }

  return <Card title="Kampagneidéer" subtitle="Find et budskab, vælg en side og gem idéen til senere."
    action={<Link className="text-button" href={href("/keywords")}>Find søgeord <ArrowUpRight size={15} aria-hidden /></Link>}>
    {feedback && <p className="campaign-feedback" role="status">{feedback}</p>}
    {error && <Fault error={error} />}
    {loading && !opportunities.length && !saved.length ? <Loading /> : <div className="campaign-idea-groups">
      {available.length > 0 && <div className="campaign-idea-group"><h3>Forslag til dig</h3>
        <ul className="campaign-idea-list">{available.map((idea) => render(idea))}</ul></div>}
      {saved.length > 0 && <div className="campaign-idea-group"><h3>Mine gemte idéer</h3>
        <ul className="campaign-idea-list">{saved.map((entry) => render(entry.data.idea, entry))}</ul></div>}
      {!available.length && !saved.length && <p className="muted">Der er ingen idéer til de valgte kampagnefiltre. Prøv at vælge alle produkter, eller undersøg et søgeord.</p>}
    </div>}
  </Card>;
}
