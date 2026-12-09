import { Button } from '../Button';
import { ChipPopover } from '../ui/ChipPopover';
import {
  countActiveMapLayerFilters,
  createDefaultMapLayerFilters,
  isDefaultMapLayerFilters,
  type MapEdgeLayerFilter,
  type MapLayerFilters,
  type MapNodeKindFilter,
} from './knowledgeGraph';
import './KnowledgeGraphFiltersPopover.css';

const NODE_KIND_OPTIONS: ReadonlyArray<{ key: keyof MapNodeKindFilter; label: string }> = [
  { key: 'moc', label: 'Topic maps (MOC)' },
  { key: 'decision', label: 'Decisions & arch' },
  { key: 'note', label: 'Notes' },
  { key: 'document', label: 'Documents' },
  { key: 'reference', label: 'Tasks & reports' },
];

const EDGE_LAYER_OPTIONS: ReadonlyArray<{
  key: keyof MapEdgeLayerFilter;
  label: string;
  clusterOnly?: boolean;
}> = [
  { key: 'outgoing', label: 'Outgoing links' },
  { key: 'backlink', label: 'Incoming backlinks' },
  { key: 'mutual', label: 'Mutual links' },
  { key: 'cluster', label: 'Cross-cluster links', clusterOnly: true },
];

export interface KnowledgeGraphFiltersPopoverProps {
  filters: MapLayerFilters;
  onChange: (next: MapLayerFilters) => void;
  showClusterLayer?: boolean;
  disabled?: boolean;
}

/**
 * Shared `Filters` popover for Galaxy & Local Ego Knowledge maps (`F14` Line 6).
 * Toggles visible node kinds and edge direction layers client-side without
 * relaxing backend Compartment or reader authorization.
 */
export function KnowledgeGraphFiltersPopover({
  filters,
  onChange,
  showClusterLayer = false,
  disabled = false,
}: KnowledgeGraphFiltersPopoverProps) {
  const counts = countActiveMapLayerFilters(filters, showClusterLayer);
  const allActive = isDefaultMapLayerFilters(filters, showClusterLayer);
  const summary = allActive ? 'all layers' : `${counts.active} of ${counts.total}`;

  const toggleKind = (key: keyof MapNodeKindFilter) => {
    onChange({
      ...filters,
      kinds: { ...filters.kinds, [key]: !filters.kinds[key] },
    });
  };

  const toggleEdge = (key: keyof MapEdgeLayerFilter) => {
    onChange({
      ...filters,
      edges: { ...filters.edges, [key]: !filters.edges[key] },
    });
  };

  return (
    <ChipPopover
      name="Filters"
      summary={summary}
      disabled={disabled}
      footer={
        !allActive ? (
          <Button
            variant="secondary"
            size="compact"
            onClick={() => onChange(createDefaultMapLayerFilters())}
          >
            Reset layers
          </Button>
        ) : undefined
      }
    >
      <div className="kv-graph-filters-group" role="group" aria-label="Node kinds">
        <p className="kv-graph-filters-title">Node kinds</p>
        {NODE_KIND_OPTIONS.map((opt) => (
          <label key={opt.key} className="kv-graph-filters-option">
            <input
              type="checkbox"
              checked={filters.kinds[opt.key]}
              onChange={() => toggleKind(opt.key)}
            />
            <span>{opt.label}</span>
          </label>
        ))}
      </div>

      <div className="kv-graph-filters-group" role="group" aria-label="Edge layers">
        <p className="kv-graph-filters-title">Edge layers</p>
        {EDGE_LAYER_OPTIONS.filter((opt) => showClusterLayer || !opt.clusterOnly).map((opt) => (
          <label key={opt.key} className="kv-graph-filters-option">
            <input
              type="checkbox"
              checked={filters.edges[opt.key]}
              onChange={() => toggleEdge(opt.key)}
            />
            <span>{opt.label}</span>
          </label>
        ))}
      </div>
    </ChipPopover>
  );
}
