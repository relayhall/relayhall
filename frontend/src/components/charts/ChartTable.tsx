import React from 'react';
import { ScrollTable } from '../ui/ScrollTable';

export interface ChartTableColumn {
  key: string;
  label: string;
  numeric?: boolean;
}

export interface ChartTableRow {
  key: string;
  label: string;
  cells: Record<string, string>;
}

interface ChartTableProps {
  caption: string;
  summaryLabel?: string;
  columns: ReadonlyArray<ChartTableColumn>;
  rows: ReadonlyArray<ChartTableRow>;
  note?: string;
}

export const ChartTable: React.FC<ChartTableProps> = ({
  caption,
  summaryLabel = 'Show data table',
  columns,
  rows,
  note,
}) => {
  return (
    <details className="chart-table-details">
      <summary className="chart-table-summary">{summaryLabel}</summary>
      <div className="chart-table-body">
        {note && <p className="telemetry-note chart-table-note">{note}</p>}
        <ScrollTable caption={caption}>
          <table className="telemetry-table chart-data-table">
            <caption className="sr-only">{caption}</caption>
            <thead>
              <tr>
                <th scope="col">Bucket</th>
                {columns.map((column) => (
                  <th
                    key={column.key}
                    scope="col"
                    className={column.numeric ? 'telemetry-numeric' : undefined}
                  >
                    {column.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key}>
                  <th scope="row">{row.label}</th>
                  {columns.map((column) => (
                    <td
                      key={column.key}
                      className={column.numeric ? 'telemetry-numeric' : undefined}
                    >
                      {row.cells[column.key] ?? '0'}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollTable>
      </div>
    </details>
  );
};
