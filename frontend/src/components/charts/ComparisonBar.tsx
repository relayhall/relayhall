import React from 'react';
import {
  formatCount,
  formatSharePercent,
  type TelemetryStatsSeries,
} from '../../utils/telemetryProjection';
import { colorForSeries } from './Axis';
import { ScrollTable } from '../ui/ScrollTable';
import './charts.css';

interface ComparisonBarProps {
  seriesData: TelemetryStatsSeries;
}

interface ComparisonRow {
  key: string;
  label: string;
  color: string;
  unstated: boolean;
  folded: boolean;
  events: number;
  errors: number;
  allTokens: number;
  allTokensUnknownConvention: number;
}

export const ComparisonBar: React.FC<ComparisonBarProps> = ({ seriesData }) => {
  const rows: ComparisonRow[] = seriesData.series.map((entry, idx) => {
    let events = 0;
    let errors = 0;
    let allTokens = 0;
    let allTokensUnknownConvention = 0;
    for (const point of entry.points) {
      events += point.events;
      errors += point.errors;
      allTokens += point.allTokens;
      allTokensUnknownConvention += point.allTokensUnknownConvention;
    }
    return {
      key: entry.key ?? (entry.folded ? 'other' : entry.unstated ? 'unstated' : `s-${idx}`),
      label: entry.label,
      color: colorForSeries({ unstated: entry.unstated, folded: entry.folded }, idx),
      unstated: entry.unstated,
      folded: entry.folded,
      events,
      errors,
      allTokens,
      allTokensUnknownConvention,
    };
  });

  rows.sort((a, b) => b.events - a.events || b.allTokens - a.allTokens || a.label.localeCompare(b.label));

  const totalEvents = rows.reduce((acc, row) => acc + row.events, 0);
  const totalUnknown = rows.reduce((acc, row) => acc + row.allTokensUnknownConvention, 0);

  if (rows.length === 0 || totalEvents === 0) {
    return (
      <div className="chart-empty-card">
        <h3 className="chart-empty-card-title">Comparison by {seriesData.by}</h3>
        <p className="telemetry-note">No events recorded in this range to compare.</p>
      </div>
    );
  }

  return (
    <figure className="chart-card">
      <div className="chart-card-header">
        <h3 className="chart-card-title">Comparison by {seriesData.by}</h3>
        <p className="chart-card-subtitle">{formatCount(totalEvents)} total events</p>
      </div>

      <div
        className="chart-compare-bar"
        role="img"
        aria-label={`Event share by ${seriesData.by}: ${rows
          .filter((r) => r.events > 0)
          .map((r) => `${r.label} ${formatSharePercent(r.events, totalEvents)}`)
          .join(', ')}`}
      >
        {rows.map((row) => {
          if (row.events <= 0) return null;
          const pct = (row.events / totalEvents) * 100;
          return (
            <div
              key={row.key}
              className="chart-compare-segment"
              style={{ width: `${pct}%`, backgroundColor: row.color }}
              title={`${row.label}: ${formatCount(row.events)} (${formatSharePercent(row.events, totalEvents)})`}
            />
          );
        })}
      </div>

      <ScrollTable caption={`Comparison by ${seriesData.by}`}>
        <table className="telemetry-table">
          <caption className="sr-only">Ranked totals by {seriesData.by}</caption>
          <thead>
            <tr>
              <th scope="col">Series</th>
              <th scope="col" className="telemetry-numeric">Share</th>
              <th scope="col" className="telemetry-numeric">Events</th>
              <th scope="col" className="telemetry-numeric">Errors</th>
              <th scope="col" className="telemetry-numeric">All tokens</th>
              {totalUnknown > 0 && (
                <th scope="col" className="telemetry-numeric">Unknown conv.</th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key}>
                <th scope="row">
                  <span className="chart-legend-item">
                    <span
                      className="chart-legend-swatch"
                      style={{ backgroundColor: row.color }}
                      aria-hidden="true"
                    />
                    <span>{row.label}</span>
                  </span>
                </th>
                <td className="telemetry-numeric">{formatSharePercent(row.events, totalEvents)}</td>
                <td className="telemetry-numeric">{formatCount(row.events)}</td>
                <td className="telemetry-numeric">{formatCount(row.errors)}</td>
                <td className="telemetry-numeric">{formatCount(row.allTokens)}</td>
                {totalUnknown > 0 && (
                  <td className="telemetry-numeric">{formatCount(row.allTokensUnknownConvention)}</td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </ScrollTable>
    </figure>
  );
};
