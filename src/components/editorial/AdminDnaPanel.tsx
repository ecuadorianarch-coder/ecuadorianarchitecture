import React, { useEffect, useState } from 'react';
import { Check, GitBranch, Plus, Trash2, Sparkles, AlertTriangle } from 'lucide-react';
import defaultDnaStore from '../../data/dnaLinks.json';
import {
  DNA_GENES_GLOSSARY,
  DnaLink,
  DnaLinkKind,
  DnaLinkSource,
  DnaSeedNode,
  DnaStore,
  EMPTY_DNA_STORE,
} from '../../types/dna';

interface AdminDnaPanelProps {
  article: any;
  allProjects: any[];
}

export const AdminDnaPanel: React.FC<AdminDnaPanelProps> = ({ article, allProjects }) => {
  const [store, setStore] = useState<DnaStore>(() => {
    const base = (defaultDnaStore as unknown as DnaStore) || EMPTY_DNA_STORE;
    return {
      projectGenes: base.projectGenes || {},
      seeds: Array.isArray(base.seeds) ? base.seeds : [],
      links: Array.isArray(base.links) ? base.links : [],
    };
  });

  const [saving, setSaving] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ type: 'ok' | 'warn'; text: string } | null>(null);

  // Quick-add link form state
  const [direction, setDirection] = useState<'prior' | 'derivative'>('prior');
  const [targetType, setTargetType] = useState<'project' | 'seed' | 'new-seed'>('project');
  const [selectedTargetId, setSelectedTargetId] = useState('');
  const [newSeedTitle, setNewSeedTitle] = useState('');
  const [newSeedYear, setNewSeedYear] = useState('2009');
  const [newSeedStudio, setNewSeedStudio] = useState('');
  const [newSeedTerritory, setNewSeedTerritory] = useState('Ecuador');
  const [linkKind, setLinkKind] = useState<DnaLinkKind>('herencia');
  const [linkSource, setLinkSource] = useState<DnaLinkSource>('Campo');
  const [linkReason, setLinkReason] = useState('');

  useEffect(() => {
    let active = true;
    fetch('/api/dna-links')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!active || !data || typeof data !== 'object') return;
        setStore({
          projectGenes: data.projectGenes || {},
          seeds: Array.isArray(data.seeds) ? data.seeds : [],
          links: Array.isArray(data.links) ? data.links : [],
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [article?.id]);

  const persistStore = async (nextStore: DnaStore) => {
    setStore(nextStore);
    setSaving(true);
    setStatusMsg(null);
    try {
      let token = '';
      try {
        const raw = localStorage.getItem('ea_admin_session') || sessionStorage.getItem('ea_admin_session');
        if (raw) token = JSON.parse(raw).token || '';
      } catch {}

      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = `Bearer ${token}`;

      const res = await fetch('/api/dna-links', {
        method: 'POST',
        headers,
        body: JSON.stringify(nextStore, null, 2),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusMsg({ type: 'warn', text: json.error || `Error HTTP ${res.status}` });
      } else if (json.cloud === false) {
        setStatusMsg({ type: 'warn', text: 'Guardado localmente, pero falló la sincronización en Supabase.' });
      } else {
        setStatusMsg({ type: 'ok', text: '✓ Red ADN sincronizada en la nube.' });
        setTimeout(() => setStatusMsg(null), 3500);
      }
    } catch (err: any) {
      setStatusMsg({ type: 'warn', text: err.message || 'Error de red' });
    } finally {
      setSaving(false);
    }
  };

  if (!article?.id) return null;

  const projectId = article.id;
  const currentGenes = store.projectGenes[projectId] || [];

  const toggleGene = (geneId: string) => {
    const nextGenes = currentGenes.includes(geneId)
      ? currentGenes.filter((g) => g !== geneId)
      : [...currentGenes, geneId];
    persistStore({
      ...store,
      projectGenes: { ...store.projectGenes, [projectId]: nextGenes },
    });
  };

  const resolveTitle = (id: string) => {
    const p = allProjects.find((x) => x.id === id || x.slug === id);
    if (p) return `${p.title} (${p.year || 's/f'})`;
    const s = store.seeds.find((x) => x.id === id);
    if (s) return `○ ${s.title} (${s.year})`;
    return id;
  };

  const handleAddLink = () => {
    if (!linkReason.trim()) {
      setStatusMsg({ type: 'warn', text: 'Escribe en 1 frase qué viajó o qué se corrigió.' });
      return;
    }

    let nextSeeds = [...store.seeds];
    let otherId = selectedTargetId;

    if (targetType === 'new-seed') {
      if (!newSeedTitle.trim()) {
        setStatusMsg({ type: 'warn', text: 'Escribe el nombre de la obra histórica o semilla.' });
        return;
      }
      const yr = Number(newSeedYear) || 2009;
      const slug = newSeedTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 36);
      otherId = `seed-${slug}-${yr}`;
      const shortWords = newSeedTitle.trim().split(/\s+/).slice(0, 2).join(' ');
      const newSeed: DnaSeedNode = {
        id: otherId,
        shortLabel: `${shortWords}, ${yr < 1980 ? 'Vern.' : String(yr).slice(-2)}`,
        title: newSeedTitle.trim(),
        year: yr,
        territory: newSeedTerritory.trim() || 'Ecuador',
        studio: newSeedStudio.trim() || 'Referente Histórico',
        summary: `Nodo semilla registrado desde ${article.title}.`,
        genes: [],
      };
      if (!nextSeeds.some((s) => s.id === otherId)) {
        nextSeeds.push(newSeed);
      }
    }

    if (!otherId) {
      setStatusMsg({ type: 'warn', text: 'Selecciona una obra o semilla para conectar.' });
      return;
    }

    const newLink: DnaLink = {
      id: `dna-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      fromId: direction === 'prior' ? otherId : projectId,
      toId: direction === 'prior' ? projectId : otherId,
      kind: linkKind,
      source: linkSource,
      reason: linkReason.trim(),
      status: 'approved',
      createdAt: new Date().toISOString(),
    };

    setLinkReason('');
    setNewSeedTitle('');
    persistStore({
      ...store,
      seeds: nextSeeds,
      links: [...store.links, newLink],
    });
  };

  const approveLink = (id: string) => {
    persistStore({
      ...store,
      links: store.links.map((l) => (l.id === id ? { ...l, status: 'approved' } : l)),
    });
  };

  const deleteLink = (id: string) => {
    persistStore({
      ...store,
      links: store.links.filter((l) => l.id !== id),
    });
  };

  const pendingLinks = store.links.filter((l) => l.status === 'pending');
  const projectLinks = store.links.filter(
    (l) =>
      l.status === 'approved' &&
      (l.fromId === projectId || l.toId === projectId || (article.slug && (l.fromId === article.slug || l.toId === article.slug)))
  );

  const otherProjects = allProjects.filter((p) => p.id !== projectId);

  return (
    <div className="space-y-4 pt-2 text-white">
      <div className="flex items-center justify-between border-b border-white/10 pb-2">
        <span className="font-anton text-xs uppercase tracking-wider text-white flex items-center gap-1.5">
          <GitBranch className="w-3.5 h-3.5 text-amber-400" />
          ADN Y RED DE CONEXIONES
        </span>
        <span className="text-[10px] font-mono text-white/50">
          {saving ? 'Guardando...' : `${currentGenes.length} genes · ${projectLinks.length} vínculos`}
        </span>
      </div>

      {statusMsg && (
        <div
          className={`p-2 text-[11px] font-mono border ${
            statusMsg.type === 'ok'
              ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300'
              : 'bg-amber-500/15 border-amber-500/40 text-amber-300'
          }`}
        >
          {statusMsg.text}
        </div>
      )}

      {/* 1. PENDING READER PROPOSALS (1-Click Moderation) */}
      {pendingLinks.length > 0 && (
        <div className="p-2.5 bg-amber-500/10 border border-amber-400/40 space-y-2">
          <div className="flex items-center gap-1.5 font-mono text-[10px] uppercase font-bold text-amber-300">
            <AlertTriangle className="w-3.5 h-3.5" />
            {pendingLinks.length} propuesta(s) de lectores por revisar
          </div>
          {pendingLinks.map((pl) => (
            <div key={pl.id} className="p-2 bg-black/40 border border-white/10 space-y-1.5 text-[11px]">
              <div className="font-mono text-[10px] text-white/70">
                {resolveTitle(pl.fromId)} <span className="text-amber-400 font-bold">→</span> {resolveTitle(pl.toId)}
              </div>
              <p className="text-white/90 leading-snug">{pl.reason}</p>
              <div className="flex items-center justify-between pt-1">
                <span className="font-mono text-[9.5px] text-white/50">
                  Por: {pl.proposedBy || 'Comunidad'} · [{pl.kind}]
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => approveLink(pl.id)}
                    className="px-2 py-0.5 bg-emerald-600 hover:bg-emerald-500 text-white font-mono text-[10px] flex items-center gap-1 cursor-pointer"
                  >
                    <Check className="w-3 h-3" /> Aprobar
                  </button>
                  <button
                    type="button"
                    onClick={() => deleteLink(pl.id)}
                    className="px-2 py-0.5 bg-red-600/80 hover:bg-red-500 text-white font-mono text-[10px] cursor-pointer"
                  >
                    Descartar
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* 2. GLOSARIO MAESTRO DE GENES (Checkboxes) */}
      <div className="space-y-2">
        <div className="font-mono text-[10px] uppercase tracking-wider text-white/60">
          1. Genes de esta obra (Glosario Maestro EA)
        </div>
        {(['recursos', 'memoria', 'proceso'] as const).map((fam) => (
          <div key={fam} className="space-y-1">
            <span className="font-mono text-[9px] uppercase text-white/40 block">
              {fam === 'recursos' ? 'Recursos y Fractura' : fam === 'memoria' ? 'Memoria y Territorio' : 'Oficio y Proceso'}
            </span>
            <div className="flex flex-wrap gap-1">
              {DNA_GENES_GLOSSARY.filter((g) => g.family === fam).map((gene) => {
                const active = currentGenes.includes(gene.id);
                return (
                  <button
                    key={gene.id}
                    type="button"
                    onClick={() => toggleGene(gene.id)}
                    className={`px-2 py-1 font-mono text-[10px] border transition-colors cursor-pointer ${
                      active
                        ? 'bg-[#FAF9F5] text-black border-white font-bold'
                        : 'bg-[#1c1c1c] text-white/65 border-white/15 hover:border-white/40'
                    }`}
                  >
                    {active ? '✓ ' : '+ '}
                    {gene.label}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>

      {/* 3. EXISTING APPROVED LINKS FOR THIS PROJECT */}
      <div className="space-y-2 pt-2 border-t border-white/10">
        <div className="font-mono text-[10px] uppercase tracking-wider text-white/60">
          2. Vínculos verificados ({projectLinks.length})
        </div>
        {projectLinks.length === 0 ? (
          <p className="font-mono text-[10.5px] text-white/40 italic">
            Sin vínculos explícitos aún. Agrega uno abajo solo si existe una conexión real.
          </p>
        ) : (
          <div className="space-y-1.5">
            {projectLinks.map((l) => {
              const isIncoming = l.toId === projectId || (article.slug && l.toId === article.slug);
              const otherId = isIncoming ? l.fromId : l.toId;
              return (
                <div
                  key={l.id}
                  className="p-2 bg-[#1a1a1a] border border-white/15 flex items-start justify-between gap-2 text-[11px]"
                >
                  <div className="space-y-0.5 min-w-0">
                    <div className="font-mono text-[10px] text-amber-300 font-bold">
                      {isIncoming ? '← VIENE DE: ' : '→ SEMBRÓ EN: '}
                      <span className="text-white">{resolveTitle(otherId)}</span>
                    </div>
                    <p className="text-white/75 text-[11px] leading-snug">{l.reason}</p>
                    <div className="font-mono text-[9.5px] text-white/45">
                      Tipo: {l.kind} · Fuente: [{l.source}]
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => deleteLink(l.id)}
                    className="p-1 text-white/40 hover:text-red-400 cursor-pointer shrink-0"
                    title="Eliminar vínculo"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 4. QUICK-ADD REAL CONNECTION (Works in any chronological order + Seed Nodes!) */}
      <div className="space-y-2.5 p-2.5 bg-[#161616] border border-white/15">
        <div className="font-mono text-[10px] uppercase font-bold text-white/80 flex items-center gap-1.5">
          <Sparkles className="w-3.5 h-3.5 text-amber-400" />
          3. Agregar conexión real
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => setDirection('prior')}
            className={`py-1.5 font-mono text-[10px] border cursor-pointer ${
              direction === 'prior' ? 'bg-white text-black border-white font-bold' : 'bg-black/40 text-white/60 border-white/15'
            }`}
          >
            ← Viene de (Origen)
          </button>
          <button
            type="button"
            onClick={() => setDirection('derivative')}
            className={`py-1.5 font-mono text-[10px] border cursor-pointer ${
              direction === 'derivative' ? 'bg-white text-black border-white font-bold' : 'bg-black/40 text-white/60 border-white/15'
            }`}
          >
            → Sembró en (Impacto)
          </button>
        </div>

        <div className="grid grid-cols-3 gap-1">
          {(['project', 'seed', 'new-seed'] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => {
                setTargetType(t);
                setSelectedTargetId('');
              }}
              className={`py-1 font-mono text-[9.5px] border cursor-pointer ${
                targetType === t ? 'bg-amber-400/20 text-amber-300 border-amber-400/60' : 'bg-black/30 text-white/55 border-white/10'
              }`}
            >
              {t === 'project' ? 'Obra EA' : t === 'seed' ? 'Semilla' : '+ Nueva Semilla'}
            </button>
          ))}
        </div>

        {targetType === 'project' && (
          <select
            value={selectedTargetId}
            onChange={(e) => setSelectedTargetId(e.target.value)}
            className="w-full p-1.5 bg-black border border-white/20 text-white font-mono text-[11px]"
          >
            <option value="">— Seleccionar proyecto publicado —</option>
            {otherProjects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title} ({p.year || 's/f'})
              </option>
            ))}
          </select>
        )}

        {targetType === 'seed' && (
          <select
            value={selectedTargetId}
            onChange={(e) => setSelectedTargetId(e.target.value)}
            className="w-full p-1.5 bg-black border border-white/20 text-white font-mono text-[11px]"
          >
            <option value="">— Seleccionar semilla histórica —</option>
            {store.seeds.map((s) => (
              <option key={s.id} value={s.id}>
                ○ {s.title} ({s.year})
              </option>
            ))}
          </select>
        )}

        {targetType === 'new-seed' && (
          <div className="grid grid-cols-3 gap-1.5">
            <input
              type="text"
              value={newSeedTitle}
              onChange={(e) => setNewSeedTitle(e.target.value)}
              placeholder="Obra histórica / saber vernáculo"
              className="col-span-2 p-1.5 bg-black border border-white/20 text-white font-mono text-[11px]"
            />
            <input
              type="number"
              value={newSeedYear}
              onChange={(e) => setNewSeedYear(e.target.value)}
              placeholder="Año"
              className="p-1.5 bg-black border border-white/20 text-white font-mono text-[11px]"
            />
            <input
              type="text"
              value={newSeedStudio}
              onChange={(e) => setNewSeedStudio(e.target.value)}
              placeholder="Estudio / Autor"
              className="col-span-2 p-1.5 bg-black border border-white/20 text-white font-mono text-[11px]"
            />
            <input
              type="text"
              value={newSeedTerritory}
              onChange={(e) => setNewSeedTerritory(e.target.value)}
              placeholder="Territorio"
              className="p-1.5 bg-black border border-white/20 text-white font-mono text-[11px]"
            />
          </div>
        )}

        <div className="grid grid-cols-2 gap-1.5">
          <select
            value={linkKind}
            onChange={(e) => setLinkKind(e.target.value as DnaLinkKind)}
            className="p-1.5 bg-black border border-white/20 text-white font-mono text-[10.5px]"
          >
            <option value="herencia">→ Herencia directa</option>
            <option value="correccion">↻ Corrección técnica</option>
            <option value="afinidad">↔ ADN compartido</option>
            <option value="hipotesis">? Hipótesis abierta</option>
          </select>
          <select
            value={linkSource}
            onChange={(e) => setLinkSource(e.target.value as DnaLinkSource)}
            className="p-1.5 bg-black border border-white/20 text-white font-mono text-[10.5px]"
          >
            <option value="Autor">Fuente: [Autor]</option>
            <option value="Campo">Fuente: [Campo]</option>
            <option value="Red">Fuente: [Red]</option>
            <option value="Hipótesis">Fuente: [Hipótesis]</option>
          </select>
        </div>

        <textarea
          rows={2}
          value={linkReason}
          onChange={(e) => setLinkReason(e.target.value)}
          placeholder="¿Qué viajó o se corrigió? (1 frase corta para el lector y el libro)"
          className="w-full p-1.5 bg-black border border-white/20 text-white font-mono text-[11px]"
        />

        <button
          type="button"
          onClick={handleAddLink}
          disabled={saving}
          className="w-full py-2 bg-[#FAF9F5] text-black hover:bg-white font-anton text-xs uppercase tracking-wider flex items-center justify-center gap-1.5 disabled:opacity-50 cursor-pointer"
        >
          <Plus className="w-3.5 h-3.5" />
          Guardar vínculo en la red
        </button>
      </div>
    </div>
  );
};
