import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  GitBranch,
  History,
  Sparkles,
  Plus,
  X,
  CheckCircle2,
  ExternalLink,
  RotateCcw,
} from 'lucide-react';
import defaultDnaStore from '../../data/dnaLinks.json';
import {
  DNA_GENES_GLOSSARY,
  DnaLink,
  DnaLinkKind,
  DnaSeedNode,
  DnaStore,
  EMPTY_DNA_STORE,
} from '../../types/dna';
import { getCachedMediaUrl } from '../../utils/mediaUpload';

interface ProjectDnaGraphProps {
  currentProject: any;
  allProjects: any[];
  onSelectProject?: (id: string) => void;
}

interface GraphNode {
  id: string;
  shortLabel: string;
  title: string;
  studio: string;
  year: number;
  territory: string;
  summary: string;
  heroImage?: string;
  isCurrent: boolean;
  isSeed: boolean;
  genes: string[];
  role: 'current' | 'prior' | 'derivative' | 'peer';
  degree: number;
  x: number;
  y: number;
  r: number;
}

interface GraphEdge {
  id: string;
  fromId: string;
  toId: string;
  kind: DnaLinkKind;
  source: string;
  reason: string;
  weight: number; // 1 = weak, 2 = medium, 3 = strong
}

const GENE_MAP = Object.fromEntries(DNA_GENES_GLOSSARY.map((g) => [g.id, g]));

function makeShortLabel(title: string, year: number | string): string {
  const clean = (title || 'Obra')
    .replace(/^(el|la|los|las|pabellón|proyecto|espacio)\s+/i, '')
    .trim();
  const words = clean.split(/\s+/).slice(0, 2).join(' ');
  const truncated = words.length > 16 ? words.slice(0, 15) + '…' : words;
  const yr = Number(year);
  const yrStr = !Number.isNaN(yr) && yr > 0 ? (yr < 1980 ? 'Vern.' : String(yr).slice(-2)) : '';
  return yrStr ? `${truncated} '${yrStr}` : truncated;
}

function getYearFill(year: number): string {
  if (!year || year < 1995) return '#D6CFC2'; // Raíz / Vernáculo (arena claro)
  if (year < 2015) return '#B8AA96'; // Fractura temprana
  if (year < 2022) return '#8C7A6B'; // Expansión
  if (year < 2025) return '#4A433E'; // Reciente
  return '#141413'; // Presente vivo (tinta oscura)
}

function getKindMeta(kind: DnaLinkKind) {
  switch (kind) {
    case 'correccion':
      return { label: '↻ Corrección técnica', color: '#B45309', short: '↻' };
    case 'herencia':
      return { label: '→ Herencia directa', color: '#C85A32', short: '→' };
    case 'afinidad':
      return { label: '↔ ADN compartido', color: '#2A8C82', short: '↔' };
    default:
      return { label: '? Hipótesis abierta', color: '#6B7280', short: '?' };
  }
}

function getMasterBuilderNames(proj: any): string[] {
  const names: string[] = [];
  if (proj?.datos?.maestroMayor && typeof proj.datos.maestroMayor === 'string') {
    const clean = proj.datos.maestroMayor.trim().toLowerCase();
    if (clean.length > 3) names.push(clean);
  }
  if (Array.isArray(proj?.datos?.equipoTrabajo)) {
    proj.datos.equipoTrabajo.forEach((m: any) => {
      if (m?.nombre && typeof m.nombre === 'string' && m.nombre.trim().length > 3) {
        names.push(m.nombre.trim().toLowerCase());
      }
    });
  }
  return names;
}

export const ProjectDnaGraph: React.FC<ProjectDnaGraphProps> = ({
  currentProject,
  allProjects,
  onSelectProject,
}) => {
  const [dnaStore, setDnaStore] = useState<DnaStore>(() => {
    const base = (defaultDnaStore as unknown as DnaStore) || EMPTY_DNA_STORE;
    return {
      projectGenes: base.projectGenes || {},
      seeds: Array.isArray(base.seeds) ? base.seeds : [],
      links: Array.isArray(base.links) ? base.links : [],
    };
  });

  const [activeView, setActiveView] = useState<'graph' | 'prior' | 'derivative'>('graph');
  const [selectedNodeId, setSelectedNodeId] = useState<string>(currentProject?.id || '');
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);

  // Reader Proposal Modal state
  const [isProposeOpen, setIsProposeOpen] = useState(false);
  const [propTargetMode, setPropTargetMode] = useState<'existing' | 'seed'>('existing');
  const [propDirection, setPropDirection] = useState<'prior' | 'derivative'>('prior');
  const [propOtherId, setPropOtherId] = useState('');
  const [propSeedTitle, setPropSeedTitle] = useState('');
  const [propSeedYear, setPropSeedYear] = useState('2015');
  const [propSeedStudio, setPropSeedStudio] = useState('');
  const [propKind, setPropKind] = useState<DnaLinkKind>('herencia');
  const [propReason, setPropReason] = useState('');
  const [propAuthor, setPropAuthor] = useState('');
  const [propSubmitting, setPropSubmitting] = useState(false);
  const [propSuccess, setPropSuccess] = useState(false);
  const [propError, setPropError] = useState('');

  // Load latest DNA links from server (cached 5m + ETag 304 = ~0 bytes)
  useEffect(() => {
    let active = true;
    fetch('/api/dna-links')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!active || !data || typeof data !== 'object') return;
        setDnaStore({
          projectGenes: data.projectGenes || {},
          seeds: Array.isArray(data.seeds) ? data.seeds : [],
          links: Array.isArray(data.links) ? data.links : [],
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    setSelectedNodeId(currentProject?.id || '');
  }, [currentProject?.id]);

  // Build Connected Papers-style neighborhood graph for currentProject
  const { nodes, edges, priorNodes, derivativeNodes } = useMemo(() => {
    if (!currentProject) {
      return { nodes: [], edges: [], priorNodes: [], derivativeNodes: [] };
    }

    const currId = currentProject.id;
    const currSlug = currentProject.slug;
    const matchesCurrent = (id: string) => id === currId || (currSlug && id === currSlug);

    const projectById = new Map<string, any>();
    allProjects.forEach((p) => {
      if (p.id) projectById.set(p.id, p);
      if (p.slug) projectById.set(p.slug, p);
    });

    const seedById = new Map<string, DnaSeedNode>();
    dnaStore.seeds.forEach((s) => seedById.set(s.id, s));

    const getGenesFor = (id: string, proj?: any): string[] => {
      const fromStore = dnaStore.projectGenes[id] || (proj?.slug ? dnaStore.projectGenes[proj.slug] : undefined);
      if (Array.isArray(fromStore) && fromStore.length > 0) return fromStore;
      if (Array.isArray(proj?.dnaGenes) && proj.dnaGenes.length > 0) return proj.dnaGenes;
      const seed = seedById.get(id);
      return seed?.genes || [];
    };

    const currGenes = getGenesFor(currId, currentProject);
    const currMasters = getMasterBuilderNames(currentProject);

    // 1. Collect explicit approved links involving currentProject
    const approvedLinks = dnaStore.links.filter((l) => l.status === 'approved');
    const collectedEdges: GraphEdge[] = [];
    const neighborRoles = new Map<string, 'prior' | 'derivative' | 'peer'>();

    approvedLinks.forEach((l) => {
      const fromIsCurr = matchesCurrent(l.fromId);
      const toIsCurr = matchesCurrent(l.toId);
      if (!fromIsCurr && !toIsCurr) return;

      const otherRawId = fromIsCurr ? l.toId : l.fromId;
      const resolvedProj = projectById.get(otherRawId);
      const otherId = resolvedProj ? resolvedProj.id : otherRawId;
      if (otherId === currId) return;

      const role: 'prior' | 'derivative' | 'peer' =
        l.kind === 'afinidad' ? 'peer' : toIsCurr ? 'prior' : 'derivative';
      if (!neighborRoles.has(otherId)) neighborRoles.set(otherId, role);

      collectedEdges.push({
        id: l.id,
        fromId: fromIsCurr ? currId : otherId,
        toId: toIsCurr ? currId : otherId,
        kind: l.kind,
        source: l.source,
        reason: l.reason,
        weight: l.kind === 'herencia' || l.kind === 'correccion' ? 3 : l.kind === 'afinidad' ? 2 : 1,
      });
    });

    // 2. Strict automatic inference (ZERO forced links: requires shared Master Builder OR >= 3 shared genes)
    allProjects.forEach((other) => {
      if (!other || other.id === currId) return;
      const alreadyLinked = collectedEdges.some(
        (e) =>
          (e.fromId === currId && e.toId === other.id) ||
          (e.fromId === other.id && e.toId === currId)
      );
      if (alreadyLinked) return;

      const otherMasters = getMasterBuilderNames(other);
      const sharedMaster = currMasters.find((m) => otherMasters.includes(m));
      const otherGenes = getGenesFor(other.id, other);
      const sharedGenes = currGenes.filter((g) => otherGenes.includes(g));

      if (sharedMaster) {
        neighborRoles.set(other.id, 'peer');
        collectedEdges.push({
          id: `auto-master-${currId}-${other.id}`,
          fromId: currId,
          toId: other.id,
          kind: 'afinidad',
          source: 'Campo',
          reason: `Comparten al mismo maestro constructor (${sharedMaster}) en la ejecución de obra.`,
          weight: 3,
        });
      } else if (sharedGenes.length >= 3) {
        const currYr = Number(currentProject.year) || 2026;
        const otherYr = Number(other.year) || 2026;
        const role = otherYr < currYr ? 'prior' : otherYr > currYr ? 'derivative' : 'peer';
        neighborRoles.set(other.id, role);
        const labels = sharedGenes.slice(0, 3).map((g) => GENE_MAP[g]?.label || g).join(', ');
        collectedEdges.push({
          id: `auto-genes-${currId}-${other.id}`,
          fromId: otherYr < currYr ? other.id : currId,
          toId: otherYr < currYr ? currId : other.id,
          kind: 'afinidad',
          source: 'Campo',
          reason: `Comparten ${sharedGenes.length} genes constructivos/territoriales: ${labels}.`,
          weight: 2,
        });
      }
    });

    // 3. Add 2nd-degree edges between neighbors (Bibliographic Coupling feel!)
    const neighborIds = Array.from(neighborRoles.keys());
    approvedLinks.forEach((l) => {
      const a = projectById.get(l.fromId)?.id || l.fromId;
      const b = projectById.get(l.toId)?.id || l.toId;
      if (neighborIds.includes(a) && neighborIds.includes(b) && a !== b) {
        collectedEdges.push({
          id: `2nd-${l.id}`,
          fromId: a,
          toId: b,
          kind: l.kind,
          source: l.source,
          reason: l.reason,
          weight: 1,
        });
      }
    });

    // 4. Construct positioned nodes (clean radial constellation around center — zero overlapping labels!)
    const buildNodeObj = (
      id: string,
      role: 'current' | 'prior' | 'derivative' | 'peer',
      x: number,
      y: number
    ): GraphNode => {
      const proj = projectById.get(id);
      const seed = seedById.get(id);
      const degree = collectedEdges.filter((e) => e.fromId === id || e.toId === id).length;

      if (proj) {
        const yr = Number(proj.year) || 2026;
        return {
          id: proj.id,
          shortLabel: makeShortLabel(proj.title, yr),
          title: proj.title || 'Proyecto EA',
          studio: proj.studio || (Array.isArray(proj.studios) ? proj.studios.join(' + ') : 'Estudio EA'),
          year: yr,
          territory: proj.location || proj.datos?.ubicacion || 'Ecuador',
          summary: proj.subtitle || proj.summary || 'Expediente arquitectónico publicado en EA.',
          heroImage: proj.heroImage ? getCachedMediaUrl(proj.heroImage) : undefined,
          isCurrent: role === 'current',
          isSeed: false,
          genes: getGenesFor(proj.id, proj),
          role,
          degree,
          x,
          y,
          r: role === 'current' ? 18 : Math.min(16, 10 + degree * 2),
        };
      }
      if (seed) {
        return {
          id: seed.id,
          shortLabel: seed.shortLabel || makeShortLabel(seed.title, seed.year),
          title: seed.title,
          studio: seed.studio || 'Referente Histórico',
          year: seed.year,
          territory: seed.territory || 'Ecuador',
          summary: seed.summary,
          isCurrent: false,
          isSeed: true,
          genes: seed.genes || [],
          role,
          degree,
          x,
          y,
          r: Math.min(15, 10 + degree * 2),
        };
      }
      return {
        id,
        shortLabel: makeShortLabel(id, ''),
        title: id,
        studio: 'Referente',
        year: 2020,
        territory: 'Ecuador',
        summary: 'Referente citado en la red de investigación.',
        isCurrent: false,
        isSeed: true,
        genes: [],
        role,
        degree,
        x,
        y,
        r: 10,
      };
    };

    const cx = 300;
    const cy = 175;
    const builtNodes: GraphNode[] = [buildNodeObj(currId, 'current', cx, cy)];

    const priors = neighborIds.filter((id) => neighborRoles.get(id) === 'prior');
    const peers = neighborIds.filter((id) => neighborRoles.get(id) === 'peer');
    const derivs = neighborIds.filter((id) => neighborRoles.get(id) === 'derivative');

    // Place Priors on the Left Arc (135° to 225°)
    priors.forEach((id, idx) => {
      const spread = priors.length === 1 ? 0 : ((idx / (priors.length - 1)) - 0.5) * 1.35;
      const angle = Math.PI + spread;
      const dist = 148 + (idx % 2) * 28;
      builtNodes.push(buildNodeObj(id, 'prior', cx + Math.cos(angle) * dist, cy + Math.sin(angle) * (dist * 0.72)));
    });

    // Place Derivatives on the Right Arc (-45° to +45°)
    derivs.forEach((id, idx) => {
      const spread = derivs.length === 1 ? 0 : ((idx / (derivs.length - 1)) - 0.5) * 1.35;
      const angle = spread;
      const dist = 148 + (idx % 2) * 28;
      builtNodes.push(buildNodeObj(id, 'derivative', cx + Math.cos(angle) * dist, cy + Math.sin(angle) * (dist * 0.72)));
    });

    // Place Peers on Top / Bottom Arcs
    peers.forEach((id, idx) => {
      const isTop = idx % 2 === 0;
      const slot = Math.floor(idx / 2);
      const countSide = Math.ceil(peers.length / 2);
      const offset = countSide === 1 ? 0 : ((slot / (countSide - 1)) - 0.5) * 1.1;
      const angle = (isTop ? -Math.PI / 2 : Math.PI / 2) + offset;
      const dist = 115 + (slot % 2) * 22;
      builtNodes.push(buildNodeObj(id, 'peer', cx + Math.cos(angle) * (dist * 1.25), cy + Math.sin(angle) * dist));
    });

    return {
      nodes: builtNodes,
      edges: collectedEdges,
      priorNodes: builtNodes.filter((n) => n.role === 'prior'),
      derivativeNodes: builtNodes.filter((n) => n.role === 'derivative'),
    };
  }, [currentProject, allProjects, dnaStore]);

  const activeNodeId = hoveredNodeId || selectedNodeId || currentProject?.id;
  const activeNode = nodes.find((n) => n.id === activeNodeId) || nodes[0];

  // Shortest-path / direct bridge explanation between currentProject and activeNode
  const bridgeEdge = useMemo(() => {
    if (!activeNode || activeNode.isCurrent) return null;
    return (
      edges.find(
        (e) =>
          (e.fromId === currentProject.id && e.toId === activeNode.id) ||
          (e.toId === currentProject.id && e.fromId === activeNode.id)
      ) || null
    );
  }, [activeNode, edges, currentProject?.id]);

  const handleSubmitProposal = async (e: React.FormEvent) => {
    e.preventDefault();
    setPropError('');
    if (!propReason.trim()) {
      setPropError('Cuéntanos brevemente qué aprendió, heredó o corrigió esta conexión.');
      return;
    }
    if (propTargetMode === 'existing' && !propOtherId) {
      setPropError('Selecciona el proyecto con el que se conecta.');
      return;
    }
    if (propTargetMode === 'seed' && !propSeedTitle.trim()) {
      setPropError('Escribe el nombre de la obra histórica o referente.');
      return;
    }

    setPropSubmitting(true);
    try {
      const fromId =
        propDirection === 'prior'
          ? propTargetMode === 'existing'
            ? propOtherId
            : ''
          : currentProject.id;
      const toId =
        propDirection === 'prior'
          ? currentProject.id
          : propTargetMode === 'existing'
            ? propOtherId
            : currentProject.id;

      const res = await fetch('/api/dna-links/propose', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fromId,
          toId,
          kind: propKind,
          reason: propReason.trim(),
          proposedBy: propAuthor.trim() || 'Lector / Comunidad EA',
          seedTitle: propTargetMode === 'seed' ? propSeedTitle.trim() : undefined,
          seedYear: propTargetMode === 'seed' ? Number(propSeedYear) || 2015 : undefined,
          seedStudio: propTargetMode === 'seed' ? propSeedStudio.trim() : undefined,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPropError(json.error || 'No se pudo enviar la propuesta.');
      } else {
        setPropSuccess(true);
        setPropReason('');
        setPropSeedTitle('');
        setPropOtherId('');
      }
    } catch {
      setPropError('Error de conexión al enviar la propuesta.');
    } finally {
      setPropSubmitting(false);
    }
  };

  if (!currentProject) return null;

  const hasConnections = nodes.length > 1;
  const otherSelectableProjects = allProjects.filter((p) => p.id !== currentProject.id);

  return (
    <section
      id="ea-dna-network"
      className="mt-12 pt-10 border-t-2 border-ea-black"
      aria-label="Red de Investigación Viva EA"
    >
      {/* Editorial Section Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 mb-6">
        <div>
          <div className="flex items-center gap-2 mb-1.5">
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 bg-ea-black text-white font-mono text-[10px] uppercase tracking-[0.18em]">
              <GitBranch className="w-3 h-3" />
              INVESTIGACIÓN VIVA · ADN EA
            </span>
            <span className="font-mono text-[10px] uppercase tracking-wider text-ea-black/50">
              {hasConnections
                ? `${nodes.length - 1} ${nodes.length - 1 === 1 ? 'vínculo verificado' : 'vínculos verificados'}`
                : 'Expediente abierto'}
            </span>
          </div>
          <h2 className="font-anton text-2xl sm:text-3xl uppercase tracking-wide text-ea-black leading-none">
            SITUADO EN LA RED ECUATORIANA
          </h2>
        </div>

        {/* Connected Papers-style 3-Tab Switcher + Propose Button */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex border border-ea-black bg-white rounded-[2px] p-0.5">
            <button
              type="button"
              onClick={() => setActiveView('graph')}
              className={`px-3 py-1 font-anton text-[11px] uppercase tracking-wider transition-colors cursor-pointer ${
                activeView === 'graph' ? 'bg-ea-black text-white' : 'text-ea-black/70 hover:text-ea-black'
              }`}
            >
              Grafo
            </button>
            <button
              type="button"
              onClick={() => setActiveView('prior')}
              className={`px-3 py-1 font-anton text-[11px] uppercase tracking-wider transition-colors cursor-pointer flex items-center gap-1 ${
                activeView === 'prior' ? 'bg-ea-black text-white' : 'text-ea-black/70 hover:text-ea-black'
              }`}
            >
              <History className="w-3 h-3" />
              Orígenes ({priorNodes.length})
            </button>
            <button
              type="button"
              onClick={() => setActiveView('derivative')}
              className={`px-3 py-1 font-anton text-[11px] uppercase tracking-wider transition-colors cursor-pointer flex items-center gap-1 ${
                activeView === 'derivative' ? 'bg-ea-black text-white' : 'text-ea-black/70 hover:text-ea-black'
              }`}
            >
              <Sparkles className="w-3 h-3" />
              Impacto ({derivativeNodes.length})
            </button>
          </div>

          <button
            type="button"
            onClick={() => {
              setPropSuccess(false);
              setPropError('');
              setIsProposeOpen(true);
            }}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-ea-black bg-[#FAF8F5] hover:bg-ea-black hover:text-white text-ea-black font-anton text-[11px] uppercase tracking-wider transition-colors rounded-[2px] cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Proponer vínculo
          </button>
        </div>
      </div>

      {/* MAIN BODY: GRAPH + SIDE PANEL (Connected Papers Layout) */}
      {activeView === 'graph' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 border-2 border-ea-black bg-[#FAF8F5] shadow-[4px_4px_0px_rgba(0,0,0,0.9)]">
          {/* Left: Minimalist Constellation Graph (8 cols) */}
          <div className="lg:col-span-8 relative flex flex-col justify-between border-b-2 lg:border-b-0 lg:border-r-2 border-ea-black bg-white/70">
            {hasConnections ? (
              <>
                <div className="w-full p-2 sm:p-4">
                  <svg
                    viewBox="0 0 600 350"
                    className="w-full h-auto max-h-[380px] block select-none"
                    role="img"
                    aria-label={`Grafo de conexiones de ${currentProject.title}`}
                  >
                    {/* Subtle directional cues */}
                    <text x="16" y="22" fontSize="9" fontFamily="monospace" fill="#9CA3AF">
                      ← ORÍGENES / ANTECEDENTES
                    </text>
                    <text x="584" y="22" textAnchor="end" fontSize="9" fontFamily="monospace" fill="#9CA3AF">
                      IMPACTO / EVOLUCIÓN →
                    </text>

                    {/* Edges (Clean, muted by default — NO text clutter on lines!) */}
                    {edges.map((edge) => {
                      const a = nodes.find((n) => n.id === edge.fromId);
                      const b = nodes.find((n) => n.id === edge.toId);
                      if (!a || !b) return null;

                      const isHighlighted =
                        activeNode &&
                        !activeNode.isCurrent &&
                        ((edge.fromId === currentProject.id && edge.toId === activeNode.id) ||
                          (edge.toId === currentProject.id && edge.fromId === activeNode.id));

                      const meta = getKindMeta(edge.kind);
                      const strokeColor = isHighlighted ? meta.color : '#A3A3A3';
                      const strokeOpacity = isHighlighted
                        ? 0.95
                        : activeNode && !activeNode.isCurrent
                          ? 0.16
                          : edge.weight === 3
                            ? 0.65
                            : 0.35;

                      return (
                        <line
                          key={edge.id}
                          x1={a.x}
                          y1={a.y}
                          x2={b.x}
                          y2={b.y}
                          stroke={strokeColor}
                          strokeWidth={isHighlighted ? 2.8 : edge.weight === 3 ? 1.8 : 1.1}
                          strokeOpacity={strokeOpacity}
                          strokeDasharray={edge.kind === 'hipotesis' ? '5 4' : undefined}
                        />
                      );
                    })}

                    {/* Nodes (Color = Year, Size = Impact, Short 2-word label!) */}
                    {nodes.map((node) => {
                      const isActive = activeNode?.id === node.id;
                      const isConnectedToActive =
                        node.isCurrent ||
                        isActive ||
                        (activeNode &&
                          edges.some(
                            (e) =>
                              (e.fromId === activeNode.id && e.toId === node.id) ||
                              (e.toId === activeNode.id && e.fromId === node.id)
                          ));
                      const opacity = activeNode && !activeNode.isCurrent && !isConnectedToActive ? 0.25 : 1;

                      return (
                        <g
                          key={node.id}
                          style={{ cursor: 'pointer', transition: 'opacity 180ms ease' }}
                          opacity={opacity}
                          onMouseEnter={() => setHoveredNodeId(node.id)}
                          onMouseLeave={() => setHoveredNodeId(null)}
                          onClick={() => setSelectedNodeId(node.id)}
                        >
                          {/* Active / Origin Halo */}
                          {(node.isCurrent || isActive) && (
                            <circle
                              cx={node.x}
                              cy={node.y}
                              r={node.r + 6}
                              fill="none"
                              stroke={node.isCurrent ? '#C85A32' : '#141413'}
                              strokeWidth={node.isCurrent ? 1.8 : 1.3}
                              strokeDasharray={node.isCurrent ? '4 2.5' : undefined}
                            />
                          )}

                          {/* Main Node Circle */}
                          <circle
                            cx={node.x}
                            cy={node.y}
                            r={node.r}
                            fill={node.isSeed ? '#FAF8F5' : getYearFill(node.year)}
                            stroke={node.isSeed ? '#141413' : '#FAF8F5'}
                            strokeWidth={node.isSeed ? 1.8 : 2}
                            strokeDasharray={node.isSeed ? '3 2' : undefined}
                          />

                          {/* Short 2-word Editorial Label */}
                          <text
                            x={node.x}
                            y={node.y + node.r + 14}
                            textAnchor="middle"
                            fontSize={node.isCurrent || isActive ? '11' : '10'}
                            fontWeight={node.isCurrent || isActive ? '700' : '500'}
                            fontFamily="ui-monospace, SFMono-Regular, monospace"
                            fill="#141413"
                          >
                            {node.shortLabel}
                          </text>
                        </g>
                      );
                    })}
                  </svg>
                </div>

                {/* Connected Papers-style Year Color Scale Legend */}
                <div className="px-4 py-2.5 border-t border-ea-black/15 bg-[#FAF8F5] flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono text-ea-black/70">
                  <div className="flex items-center gap-2">
                    <span>ANTIGUO</span>
                    <div className="flex items-center gap-1">
                      <span className="w-3 h-3 rounded-full inline-block border border-ea-black/20" style={{ background: '#D6CFC2' }} />
                      <span className="w-3 h-3 rounded-full inline-block border border-ea-black/20" style={{ background: '#B8AA96' }} />
                      <span className="w-3 h-3 rounded-full inline-block border border-ea-black/20" style={{ background: '#8C7A6B' }} />
                      <span className="w-3 h-3 rounded-full inline-block border border-ea-black/20" style={{ background: '#4A433E' }} />
                      <span className="w-3 h-3 rounded-full inline-block" style={{ background: '#141413' }} />
                    </div>
                    <span>RECIENTE</span>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="flex items-center gap-1">
                      <span className="w-2.5 h-2.5 rounded-full bg-ea-black inline-block" /> Obra EA
                    </span>
                    <span className="flex items-center gap-1">
                      <span className="w-2.5 h-2.5 rounded-full border border-dashed border-ea-black inline-block" /> Semilla histórica
                    </span>
                  </div>
                </div>
              </>
            ) : (
              /* Honest Empty State — ZERO fake lines */
              <div className="p-8 sm:p-10 flex flex-col items-center justify-center text-center min-h-[280px] space-y-3">
                <div className="w-12 h-12 rounded-full border-2 border-dashed border-ea-black/40 flex items-center justify-center">
                  <span className="w-4 h-4 rounded-full bg-ea-black" />
                </div>
                <div className="font-anton text-lg uppercase tracking-wide text-ea-black">
                  EXPEDIENTE EN TEJIDO VIVO
                </div>
                <p className="font-mono text-xs text-ea-black/65 max-w-md leading-relaxed">
                  Esta obra aún no tiene vínculos genealógicos o técnicos confirmados en el archivo. En EA no inventamos conexiones forzadas: cada vínculo se construye con evidencia real.
                </p>
                <button
                  type="button"
                  onClick={() => {
                    setPropSuccess(false);
                    setPropError('');
                    setIsProposeOpen(true);
                  }}
                  className="mt-1 inline-flex items-center gap-1.5 px-4 py-2 bg-ea-black text-white font-anton text-xs uppercase tracking-wider hover:bg-ea-black/85 transition-colors cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Aportar el primer vínculo real
                </button>
              </div>
            )}
          </div>

          {/* Right: Fixed Editorial Inspector Panel (4 cols — Connected Papers secret!) */}
          <div className="lg:col-span-4 p-4 sm:p-5 flex flex-col justify-between bg-[#FAF8F5] space-y-4">
            {activeNode && (
              <div className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono text-[10px] uppercase tracking-widest px-1.5 py-0.5 border border-ea-black/30 text-ea-black/70">
                    {activeNode.isCurrent
                      ? 'OBRA ACTUAL'
                      : activeNode.isSeed
                        ? 'NODO SEMILLA · HISTÓRICO'
                        : activeNode.role === 'prior'
                          ? '← ORIGEN / ANTECEDENTE'
                          : activeNode.role === 'derivative'
                            ? '→ IMPACTO / EVOLUCIÓN'
                            : '↔ AFINIDAD ADN'}
                  </span>
                  <span className="font-mono text-xs font-bold text-ea-black">{activeNode.year}</span>
                </div>

                {activeNode.heroImage && (
                  <div className="w-full h-28 overflow-hidden border border-ea-black/20 bg-black/5">
                    <img
                      src={activeNode.heroImage}
                      alt={activeNode.title}
                      className="w-full h-full object-cover"
                      loading="lazy"
                    />
                  </div>
                )}

                <div>
                  <h3 className="font-anton text-lg uppercase leading-tight text-ea-black">
                    {activeNode.title}
                  </h3>
                  <p className="font-mono text-[11px] text-ea-black/65 mt-0.5">
                    {activeNode.studio} · {activeNode.territory}
                  </p>
                </div>

                {/* Why they connect (Shortest Path Bridge) */}
                {bridgeEdge && (
                  <div
                    className="p-3 border-l-4 bg-white border border-ea-black/15 space-y-1"
                    style={{ borderLeftColor: getKindMeta(bridgeEdge.kind).color }}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span
                        className="font-mono text-[10px] font-bold uppercase"
                        style={{ color: getKindMeta(bridgeEdge.kind).color }}
                      >
                        {getKindMeta(bridgeEdge.kind).label}
                      </span>
                      <span className="font-mono text-[9.5px] px-1.5 py-0.5 bg-black/5 text-ea-black/70">
                        Fuente: [{bridgeEdge.source}]
                      </span>
                    </div>
                    <p className="text-xs text-ea-black/85 leading-relaxed">
                      {bridgeEdge.reason}
                    </p>
                  </div>
                )}

                {!bridgeEdge && (
                  <p className="text-xs text-ea-black/75 leading-relaxed line-clamp-4">
                    {activeNode.summary}
                  </p>
                )}

                {/* Genes Badges */}
                {activeNode.genes.length > 0 && (
                  <div className="pt-1">
                    <span className="font-mono text-[9.5px] uppercase tracking-wider text-ea-black/50 block mb-1.5">
                      GENES DE ADN
                    </span>
                    <div className="flex flex-wrap gap-1">
                      {activeNode.genes.map((gId) => (
                        <span
                          key={gId}
                          className="px-2 py-0.5 bg-white border border-ea-black/25 font-mono text-[10px] text-ea-black"
                        >
                          {GENE_MAP[gId]?.label || gId}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Action Footer inside Side Panel */}
            <div className="pt-3 border-t border-ea-black/15 flex items-center justify-between gap-2">
              {activeNode && !activeNode.isCurrent && !activeNode.isSeed && onSelectProject ? (
                <button
                  type="button"
                  onClick={() => onSelectProject(activeNode.id)}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-ea-black text-white font-anton text-xs uppercase tracking-wider hover:bg-ea-black/85 transition-colors cursor-pointer"
                >
                  <span>Abrir expediente</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </button>
              ) : activeNode && !activeNode.isCurrent ? (
                <button
                  type="button"
                  onClick={() => setSelectedNodeId(currentProject.id)}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 border border-ea-black/30 text-ea-black font-mono text-[11px] hover:bg-black/5 transition-colors cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  Volver a obra actual
                </button>
              ) : (
                <span className="font-mono text-[10px] text-ea-black/50">
                  {hasConnections
                    ? 'Pasa el cursor o haz clic en un nodo para inspeccionar el vínculo.'
                    : 'Metodología de investigación viva EA.'}
                </span>
              )}
            </div>
          </div>
        </div>
      )}

      {/* TAB 2 & 3: PRIOR WORKS & DERIVATIVE WORKS CLEAN LISTS */}
      {(activeView === 'prior' || activeView === 'derivative') && (
        <div className="border-2 border-ea-black bg-[#FAF8F5] p-5 shadow-[4px_4px_0px_rgba(0,0,0,0.9)]">
          {(() => {
            const list = activeView === 'prior' ? priorNodes : derivativeNodes;
            if (list.length === 0) {
              return (
                <div className="py-8 text-center space-y-2">
                  <p className="font-mono text-xs text-ea-black/65">
                    {activeView === 'prior'
                      ? 'Aún no hay obras origen o antecedentes registrados para este expediente.'
                      : 'Aún no hay obras posteriores registradas que evolucionen a partir de este expediente.'}
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setPropDirection(activeView);
                      setPropSuccess(false);
                      setIsProposeOpen(true);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 border border-ea-black font-anton text-xs uppercase tracking-wider hover:bg-ea-black hover:text-white transition-colors cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Proponer {activeView === 'prior' ? 'un antecedente' : 'una obra derivada'}
                  </button>
                </div>
              );
            }

            return (
              <div className="divide-y divide-ea-black/15">
                {list.map((n) => {
                  const link = edges.find(
                    (e) =>
                      (e.fromId === currentProject.id && e.toId === n.id) ||
                      (e.toId === currentProject.id && e.fromId === n.id)
                  );
                  const meta = link ? getKindMeta(link.kind) : null;
                  return (
                    <div
                      key={n.id}
                      className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-bold px-1.5 py-0.5 bg-ea-black text-white">
                            {n.year}
                          </span>
                          <span className="font-anton text-base uppercase text-ea-black">
                            {n.title}
                          </span>
                          {n.isSeed && (
                            <span className="font-mono text-[10px] px-1.5 py-0.5 border border-dashed border-ea-black/50 text-ea-black/70">
                              Semilla histórica
                            </span>
                          )}
                        </div>
                        <div className="font-mono text-[11px] text-ea-black/60">
                          {n.studio} · {n.territory}
                        </div>
                        {link && (
                          <p className="text-xs text-ea-black/85">
                            <span className="font-mono font-bold mr-1.5" style={{ color: meta?.color }}>
                              {meta?.label}:
                            </span>
                            {link.reason}{' '}
                            <span className="font-mono text-[10px] text-ea-black/50">
                              [Fuente: {link.source}]
                            </span>
                          </p>
                        )}
                      </div>

                      {!n.isSeed && onSelectProject && (
                        <button
                          type="button"
                          onClick={() => onSelectProject(n.id)}
                          className="shrink-0 inline-flex items-center gap-1 px-3 py-1.5 border border-ea-black bg-white hover:bg-ea-black hover:text-white font-anton text-xs uppercase tracking-wider transition-colors cursor-pointer"
                        >
                          Ver obra <ArrowRight className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })()}
        </div>
      )}

      {/* READER PROPOSAL MODAL (+ Proponer vínculo) */}
      {isProposeOpen && (
        <div
          className="fixed inset-0 z-[120] bg-black/70 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setIsProposeOpen(false)}
        >
          <div
            className="w-full max-w-lg bg-[#FAF8F5] border-2 border-ea-black shadow-[6px_6px_0px_#000] p-5 sm:p-6 space-y-4 max-h-[90vh] overflow-y-auto"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 border-b border-ea-black/20 pb-3">
              <div>
                <span className="font-mono text-[10px] uppercase tracking-widest text-ea-black/60">
                  INVESTIGACIÓN COLECTIVA EA
                </span>
                <h3 className="font-anton text-xl uppercase text-ea-black">
                  PROPONER UN VÍNCULO REAL
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setIsProposeOpen(false)}
                className="p-1 hover:bg-black/10 rounded cursor-pointer"
                aria-label="Cerrar"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {propSuccess ? (
              <div className="py-6 text-center space-y-3">
                <CheckCircle2 className="w-10 h-10 text-emerald-700 mx-auto" />
                <div className="font-anton text-lg uppercase text-ea-black">
                  ¡Aporte recibido en el archivo!
                </div>
                <p className="font-mono text-xs text-ea-black/70">
                  Tu vínculo entró a revisión editorial. Una vez validado, aparecerá conectado a este expediente con crédito comunitario.
                </p>
                <button
                  type="button"
                  onClick={() => setIsProposeOpen(false)}
                  className="px-4 py-2 bg-ea-black text-white font-anton text-xs uppercase tracking-wider cursor-pointer"
                >
                  Cerrar
                </button>
              </div>
            ) : (
              <form onSubmit={handleSubmitProposal} className="space-y-3.5 text-xs">
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setPropDirection('prior')}
                    className={`py-2 px-2 border font-mono text-[11px] uppercase cursor-pointer ${
                      propDirection === 'prior'
                        ? 'bg-ea-black text-white border-ea-black'
                        : 'bg-white text-ea-black border-ea-black/30'
                    }`}
                  >
                    ← Es un antecedente / origen
                  </button>
                  <button
                    type="button"
                    onClick={() => setPropDirection('derivative')}
                    className={`py-2 px-2 border font-mono text-[11px] uppercase cursor-pointer ${
                      propDirection === 'derivative'
                        ? 'bg-ea-black text-white border-ea-black'
                        : 'bg-white text-ea-black border-ea-black/30'
                    }`}
                  >
                    → Es una obra posterior
                  </button>
                </div>

                <div className="flex items-center gap-3 font-mono text-[11px]">
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      checked={propTargetMode === 'existing'}
                      onChange={() => setPropTargetMode('existing')}
                    />
                    Obra ya publicada en EA
                  </label>
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="radio"
                      checked={propTargetMode === 'seed'}
                      onChange={() => setPropTargetMode('seed')}
                    />
                    Obra histórica / externa (Semilla)
                  </label>
                </div>

                {propTargetMode === 'existing' ? (
                  <div>
                    <label className="block font-mono text-[10px] uppercase text-ea-black/70 mb-1">
                      Seleccionar obra del archivo EA
                    </label>
                    <select
                      value={propOtherId}
                      onChange={(e) => setPropOtherId(e.target.value)}
                      className="w-full p-2 border border-ea-black/40 bg-white font-mono text-xs"
                    >
                      <option value="">— Elige una obra —</option>
                      {otherSelectableProjects.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.title} ({p.year || 's/f'})
                        </option>
                      ))}
                    </select>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <div className="sm:col-span-2">
                      <label className="block font-mono text-[10px] uppercase text-ea-black/70 mb-1">
                        Nombre de la obra o saber vernáculo
                      </label>
                      <input
                        type="text"
                        value={propSeedTitle}
                        onChange={(e) => setPropSeedTitle(e.target.value)}
                        placeholder="Ej. Escuela Nueva Esperanza"
                        className="w-full p-2 border border-ea-black/40 bg-white font-mono text-xs"
                      />
                    </div>
                    <div>
                      <label className="block font-mono text-[10px] uppercase text-ea-black/70 mb-1">
                        Año aprox.
                      </label>
                      <input
                        type="number"
                        value={propSeedYear}
                        onChange={(e) => setPropSeedYear(e.target.value)}
                        className="w-full p-2 border border-ea-black/40 bg-white font-mono text-xs"
                      />
                    </div>
                    <div className="sm:col-span-3">
                      <label className="block font-mono text-[10px] uppercase text-ea-black/70 mb-1">
                        Autor / Estudio / Tradición (opcional)
                      </label>
                      <input
                        type="text"
                        value={propSeedStudio}
                        onChange={(e) => setPropSeedStudio(e.target.value)}
                        placeholder="Ej. Al Borde / Saber vernáculo costeño"
                        className="w-full p-2 border border-ea-black/40 bg-white font-mono text-xs"
                      />
                    </div>
                  </div>
                )}

                <div>
                  <label className="block font-mono text-[10px] uppercase text-ea-black/70 mb-1">
                    Tipo de vínculo
                  </label>
                  <select
                    value={propKind}
                    onChange={(e) => setPropKind(e.target.value as DnaLinkKind)}
                    className="w-full p-2 border border-ea-black/40 bg-white font-mono text-xs"
                  >
                    <option value="herencia">→ Herencia directa (aprendió técnica / proceso)</option>
                    <option value="correccion">↻ Corrección técnica (mejoró un problema previo)</option>
                    <option value="afinidad">↔ ADN compartido (mismo maestro o recurso local)</option>
                    <option value="hipotesis">? Hipótesis abierta para investigar</option>
                  </select>
                </div>

                <div>
                  <label className="block font-mono text-[10px] uppercase text-ea-black/70 mb-1">
                    ¿Qué viajó o qué cambió entre ambas obras? (1–2 frases)
                  </label>
                  <textarea
                    rows={3}
                    value={propReason}
                    onChange={(e) => setPropReason(e.target.value)}
                    placeholder="Ej. Retoma el sistema de madera local pero corrige el apoyo al suelo con zapata metálica..."
                    className="w-full p-2 border border-ea-black/40 bg-white font-mono text-xs"
                  />
                </div>

                <div>
                  <label className="block font-mono text-[10px] uppercase text-ea-black/70 mb-1">
                    Tu nombre / rol (opcional, ej. Docente PUCE, Ex-pasante)
                  </label>
                  <input
                    type="text"
                    value={propAuthor}
                    onChange={(e) => setPropAuthor(e.target.value)}
                    placeholder="Nombre o colectivo"
                    className="w-full p-2 border border-ea-black/40 bg-white font-mono text-xs"
                  />
                </div>

                {propError && (
                  <p className="text-red-700 font-mono text-[11px]">{propError}</p>
                )}

                <div className="flex items-center justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setIsProposeOpen(false)}
                    className="px-3 py-2 border border-ea-black/30 font-mono text-xs cursor-pointer"
                  >
                    Cancelar
                  </button>
                  <button
                    type="submit"
                    disabled={propSubmitting}
                    className="px-4 py-2 bg-ea-black text-white font-anton text-xs uppercase tracking-wider hover:bg-ea-black/85 disabled:opacity-50 cursor-pointer"
                  >
                    {propSubmitting ? 'Enviando...' : 'Enviar para revisión'}
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
