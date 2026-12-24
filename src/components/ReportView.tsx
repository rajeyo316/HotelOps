import React from 'react';
import { DashboardSnapshot } from '../shared/types.ts';
import { Download } from 'lucide-react';

interface ReportViewProps {
  snapshot: DashboardSnapshot;
}

export function ReportView({ snapshot }: ReportViewProps) {
  const s = snapshot.summary;
  const report = snapshot.report;
  const perf = snapshot.performance;
  const diagnosticItems = report?.diagnosticItems ?? perf.diagnosticItems;
  const categories = report?.categories ?? perf.categories;

  function downloadJsonReport() {
    const payload = report ?? {
      generatedAt: new Date().toISOString(),
      hotelTime: snapshot.hotelTime,
      dayStatus: snapshot.dayStatus,
      summary: snapshot.summary,
      categories,
      diagnosticItems,
      activeAlerts: perf.activeAlerts,
      estimatedScoreNote: perf.estimatedScoreNote,
      notices: snapshot.notices,
      apiErrors: snapshot.apiErrors,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `hotelops-report-${(snapshot.hotelTime || 'snapshot').replace(/[^a-zA-Z0-9_-]/g, '_')}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-6">
      <div className="bg-white border border-[#E2E8F0] rounded-md px-5 py-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <h2 className="text-base font-semibold text-[#0F172A]">
          {snapshot.dayStatus === 'finished' ? 'Daily report' : 'Operational summary'}
        </h2>
        <button
          type="button"
          onClick={downloadJsonReport}
          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium bg-[#0F4C81] text-white rounded-md hover:bg-[#0B3A63] cursor-pointer whitespace-nowrap shrink-0"
        >
          <Download className="w-3.5 h-3.5" />
          Export JSON
        </button>
      </div>

      <div className="bg-white border border-[#E2E8F0] rounded-md divide-y divide-[#E2E8F0]">
        <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[#E2E8F0]">
          <MetricCell label="Bookings assigned" value={s.bookingsAssigned} />
          <MetricCell
            label="Left unserved"
            value={s.bookingsLeftUnserved}
            danger={s.bookingsLeftUnserved > 0}
          />
          <MetricCell label="Cleanings done" value={s.cleaningsCompleted} />
          <MetricCell
            label="Cleanings overdue"
            value={s.cleaningsOverdue}
            danger={s.cleaningsOverdue > 0}
          />
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-[#E2E8F0]">
          <MetricCell label="Messages replied" value={`${s.messagesReplied} / ${s.messagesTotal}`} />
          <MetricCell
            label="Escalations"
            value={s.messagesEscalated}
            warn={s.messagesNeedingReview > 0}
          />
          <MetricCell label="Repairs done" value={s.repairsCompleted} />
          <MetricCell
            label="Requests / errors"
            value={`${s.apiRequestsTotal} / ${s.apiErrorsTotal}`}
            warn={s.apiErrorsTotal > 0}
          />
        </div>
      </div>

      <div className="bg-white border border-[#E2E8F0] rounded-md overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#E2E8F0] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
          <h3 className="text-sm font-semibold text-[#0F172A]">Category breakdown</h3>
          <span className="text-[11px] text-[#64748B] shrink-0">
            {perf.estimatedScoreNote}
          </span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs text-left">
            <thead className="bg-[#F8FAFC] text-[#64748B] border-b border-[#E2E8F0]">
              <tr>
                <th className="py-2.5 px-4 font-medium">Category</th>
                <th className="py-2.5 px-3 font-medium text-right">Max</th>
                <th className="py-2.5 px-3 font-medium text-right">Passed</th>
                <th className="py-2.5 px-3 font-medium text-right">Failed</th>
                <th className="py-2.5 px-3 font-medium text-right">Pending</th>
                <th className="py-2.5 px-3 font-medium text-right">Late</th>
                <th className="py-2.5 px-3 font-medium text-right">Blocked</th>
                <th className="py-2.5 px-4 font-medium text-right">Est.</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E8F0]">
              {categories.map((cat) => (
                <tr key={cat.key} className="hover:bg-[#F8FAFC]">
                  <td className="py-2.5 px-4 font-medium text-[#0F172A]">{cat.label}</td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#64748B]">
                    {cat.maxPoints}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#16A34A]">
                    {cat.successfulOperations}
                  </td>
                  <td
                    className={`py-2.5 px-3 text-right font-mono tabular-nums ${
                      cat.failedOperations > 0 ? 'text-[#DC2626] font-semibold' : 'text-[#64748B]'
                    }`}
                  >
                    {cat.failedOperations}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#475569]">
                    {cat.pendingTasks}
                  </td>
                  <td
                    className={`py-2.5 px-3 text-right font-mono tabular-nums ${
                      cat.missedDeadlines > 0 ? 'text-[#DC2626] font-semibold' : 'text-[#64748B]'
                    }`}
                  >
                    {cat.missedDeadlines}
                  </td>
                  <td
                    className={`py-2.5 px-3 text-right font-mono tabular-nums ${
                      cat.validationFailures > 0 ? 'text-[#DC2626] font-semibold' : 'text-[#64748B]'
                    }`}
                  >
                    {cat.validationFailures}
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono tabular-nums text-[#0F172A]">
                    {cat.estimatedPoints !== null ? `${cat.estimatedPoints.toFixed(1)} / ${cat.maxPoints}` : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {report && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="bg-white border border-[#E2E8F0] rounded-md p-5 space-y-3">
            <h3 className="text-sm font-semibold text-[#0F172A]">Highlights</h3>
            <ul className="space-y-2 text-xs text-[#475569] list-disc pl-4">
              {report.highlights.map((h, i) => (
                <li key={i}>{h}</li>
              ))}
            </ul>
          </div>
          <div className="bg-white border border-[#E2E8F0] rounded-md p-5 space-y-3">
            <h3 className="text-sm font-semibold text-[#0F172A]">Open issues</h3>
            {report.issues.length === 0 ? (
              <p className="text-xs text-[#64748B]">No open issues.</p>
            ) : (
              <ul className="space-y-2 text-xs text-[#DC2626] list-disc pl-4">
                {report.issues.map((issue, i) => (
                  <li key={i}>{issue}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      <div className="bg-white border border-[#E2E8F0] rounded-md overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#E2E8F0] flex items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-[#0F172A]">Diagnostic log</h3>
          <span className="font-mono tabular-nums text-[11px] text-[#64748B] shrink-0">
            {diagnosticItems.length}
          </span>
        </div>

        {diagnosticItems.length === 0 ? (
          <div className="px-5 py-8 text-center text-xs text-[#64748B]">
            No diagnostic entries.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs text-left">
              <thead className="bg-[#F8FAFC] text-[#64748B] border-b border-[#E2E8F0]">
                <tr>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Time</th>
                  <th className="py-2.5 px-3 font-medium">Category</th>
                  <th className="py-2.5 px-3 font-medium">Reference</th>
                  <th className="py-2.5 px-3 font-medium">Action</th>
                  <th className="py-2.5 px-3 font-medium">Cause</th>
                  <th className="py-2.5 px-4 font-medium">Next step</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0] align-top">
                {diagnosticItems.map((item) => (
                  <tr key={item.id} className="hover:bg-[#F8FAFC]">
                    <td className="py-2.5 px-4 font-mono tabular-nums whitespace-nowrap text-[#475569]">
                      <div>{item.hotelTime}</div>
                      <div className="text-[10px] text-[#94A3B8]">
                        {new Date(item.timestamp).toLocaleTimeString()}
                      </div>
                    </td>
                    <td className="py-2.5 px-3 whitespace-nowrap">
                      <span
                        className={`font-medium ${
                          item.severity === 'critical'
                            ? 'text-[#DC2626]'
                            : item.severity === 'warning'
                              ? 'text-[#D97706]'
                              : 'text-[#475569]'
                        }`}
                      >
                        {item.categoryLabel}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 font-mono text-[#0F172A]">{item.reference}</td>
                    <td className="py-2.5 px-3 text-[#475569]">
                      <div className="font-mono text-[11px] text-[#0F172A]">{item.apiAction}</div>
                      <div>{item.outcome}</div>
                    </td>
                    <td className="py-2.5 px-3 text-[#475569]">{item.rootCause}</td>
                    <td className="py-2.5 px-4 text-[#0F172A]">{item.recommendedFix}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}

function MetricCell({
  label,
  value,
  danger,
  warn,
}: {
  label: string;
  value: string | number;
  danger?: boolean;
  warn?: boolean;
}) {
  return (
    <div className="px-5 py-4">
      <div className="text-xs text-[#64748B]">{label}</div>
      <div
        className={`mt-1 text-xl font-semibold font-mono tabular-nums ${
          danger ? 'text-[#DC2626]' : warn ? 'text-[#D97706]' : 'text-[#0F172A]'
        }`}
      >
        {value}
      </div>
    </div>
  );
}

