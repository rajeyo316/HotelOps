import React, { useEffect, useState } from 'react';
import {
  AssessmentCategoryKey,
  CategoryPerformance,
  DashboardSnapshot,
  MonitorIncident,
} from '../shared/types.ts';
import { formatHotelClockShort } from '../shared/time.ts';

interface AssessmentMonitorViewProps {
  snapshot: DashboardSnapshot;
  onOpenReport: () => void;
}

const OFFICIAL_SCORES_STORAGE_KEY = 'hotelops_official_scores_v1';

type OfficialScoresMap = Partial<Record<AssessmentCategoryKey, string>>;

const CATEGORY_ORDER: AssessmentCategoryKey[] = [
  'room_allocation',
  'guest_comments',
  'cleaning',
  'messages_and_repairs',
  'unexpected_notice',
];

const INCIDENT_TYPE_LABELS: Record<MonitorIncident['type'], string> = {
  occupied_room_attempt: 'Occupied room attempt',
  unsuitable_room: 'Unsuitable room',
  unconfirmed_assign: 'Unconfirmed assign',
  ignored_comment: 'Ignored comment',
  guest_wait_risk: 'Wait deadline risk',
  guest_left_unserved: 'Guest left unserved',
  cleaning_delayed: 'Delayed cleaning',
  cleaning_overdue: 'Overdue cleaning',
  message_topic_mismatch: 'Topic mismatch',
  message_escalation_mismatch: 'Escalation mismatch',
  message_sla_missed: 'Message SLA missed',
  repair_unlogged: 'Unlogged repair',
  repair_delayed: 'Delayed repair',
  repair_overdue: 'Overdue repair',
  notice_deadline_risk: 'Notice deadline risk',
  notice_action_failed: 'Notice action failed',
  notice_action_paused: 'Notice action paused',
  api_mutation_error: 'Action failed',
};

export function AssessmentMonitorView({
  snapshot,
  onOpenReport,
}: AssessmentMonitorViewProps) {
  const perf = snapshot.performance;
  const [severityFilter, setSeverityFilter] = useState<'all' | 'critical' | 'warning'>('all');
  const [categoryFilter, setCategoryFilter] = useState<'all' | AssessmentCategoryKey>('all');
  const [showOfficialEditor, setShowOfficialEditor] = useState(false);
  const [officialScores, setOfficialScores] = useState<OfficialScoresMap>(() => {
    try {
      const saved = window.localStorage.getItem(OFFICIAL_SCORES_STORAGE_KEY);
      return saved ? (JSON.parse(saved) as OfficialScoresMap) : {};
    } catch {
      return {};
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(OFFICIAL_SCORES_STORAGE_KEY, JSON.stringify(officialScores));
    } catch {
      // ignore storage errors
    }
  }, [officialScores]);

  const officialEnteredValues = CATEGORY_ORDER.map((k) => {
    const raw = officialScores[k];
    if (!raw || !raw.trim()) return null;
    const num = Number(raw);
    return Number.isFinite(num) && num >= 0 ? num : null;
  });
  const anyOfficialEntered = officialEnteredValues.some((v) => v !== null);
  const officialTotalEntered = anyOfficialEntered
    ? Math.round(officialEnteredValues.reduce<number>((acc, v) => acc + (v ?? 0), 0) * 10) / 10
    : null;

  const filteredAlerts = perf.activeAlerts.filter((a) => {
    if (severityFilter !== 'all' && a.severity !== severityFilter) return false;
    if (categoryFilter !== 'all' && a.category !== categoryFilter) return false;
    return true;
  });

  const sortedCategories = [...perf.categories].sort(
    (a, b) => CATEGORY_ORDER.indexOf(a.key) - CATEGORY_ORDER.indexOf(b.key)
  );

  function updateOfficialScore(key: AssessmentCategoryKey, maxPoints: number, raw: string) {
    if (raw.trim() === '') {
      setOfficialScores((prev) => ({ ...prev, [key]: '' }));
      return;
    }
    const n = Number(raw);
    if (!Number.isFinite(n)) return;
    const clamped = Math.max(0, Math.min(maxPoints, n));
    setOfficialScores((prev) => ({ ...prev, [key]: String(clamped) }));
  }

  return (
    <div className="space-y-6">
      <div className="bg-white border border-[#E2E8F0] rounded-md px-5 py-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-base font-semibold text-[#0F172A]">Performance</h2>
            <span className="font-mono tabular-nums text-[11px] text-[#64748B]">
              {snapshot.hotelTime
                ? formatHotelClockShort(snapshot.hotelTime)
                : 'Awaiting hotel data'}
            </span>
          </div>
          <p className="text-xs text-[#64748B]">{perf.estimatedScoreNote}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowOfficialEditor((v) => !v)}
            className="px-3 py-1.5 text-xs font-medium border border-[#CBD5E1] bg-white text-[#0F172A] rounded-md hover:bg-[#F8FAFC] cursor-pointer whitespace-nowrap"
          >
            {showOfficialEditor ? 'Hide official scores' : 'Enter official scores'}
          </button>
          <button
            type="button"
            onClick={onOpenReport}
            className="px-3.5 py-1.5 text-xs font-medium bg-[#0F4C81] text-white rounded-md hover:bg-[#0B3A63] cursor-pointer whitespace-nowrap"
          >
            Daily report
          </button>
        </div>
      </div>

      <div className="bg-white border border-[#E2E8F0] rounded-md grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-[#E2E8F0]">
        <div className="px-5 py-4">
          <div className="text-xs text-[#64748B]">Estimated</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-2xl font-semibold font-mono tabular-nums text-[#0F172A]">
              {perf.estimatedTotalPoints !== null ? perf.estimatedTotalPoints.toFixed(1) : '—'}
            </span>
            <span className="text-xs font-mono text-[#64748B]">
              / {perf.totalOfficialMaxPoints}
            </span>
          </div>
          <div className="mt-1 text-[11px] text-[#64748B]">
            {perf.evaluatedCategoriesCount} of 5 categories observed
          </div>
        </div>

        <div className="px-5 py-4">
          <div className="text-xs text-[#64748B]">Official</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-2xl font-semibold font-mono tabular-nums text-[#0F4C81]">
              {officialTotalEntered !== null ? officialTotalEntered.toFixed(1) : '—'}
            </span>
            <span className="text-xs font-mono text-[#64748B]">/ 100</span>
          </div>
          <div className="mt-1 text-[11px] text-[#64748B]">
            {officialTotalEntered !== null ? 'Entered locally' : 'Not yet entered'}
          </div>
        </div>

        <div className="px-5 py-4">
          <div className="text-xs text-[#64748B]">Open alerts</div>
          <div className="mt-1 flex items-baseline gap-4">
            <span
              className={`text-2xl font-semibold font-mono tabular-nums ${
                perf.criticalCount > 0 ? 'text-[#DC2626]' : 'text-[#0F172A]'
              }`}
            >
              {perf.criticalCount}
              <span className="ml-1 text-xs font-sans font-normal text-[#64748B]">critical</span>
            </span>
            <span
              className={`text-2xl font-semibold font-mono tabular-nums ${
                perf.warningCount > 0 ? 'text-[#D97706]' : 'text-[#0F172A]'
              }`}
            >
              {perf.warningCount}
              <span className="ml-1 text-xs font-sans font-normal text-[#64748B]">warning</span>
            </span>
          </div>
          <div className="mt-1 text-[11px] text-[#64748B]">
            {perf.incidentCount === 0 ? 'No issues detected' : `${perf.incidentCount} recorded`}
          </div>
        </div>
      </div>

      {showOfficialEditor && (
        <div className="bg-white border border-[#CBD5E1] rounded-md p-5 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-[#0F172A]">Official scores</h3>
              <p className="text-xs text-[#64748B]">Stored locally in this browser.</p>
            </div>
            <button
              type="button"
              onClick={() => setOfficialScores({})}
              className="text-xs text-[#64748B] hover:text-[#DC2626] cursor-pointer self-start sm:self-auto"
            >
              Clear
            </button>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
            {sortedCategories.map((cat) => (
              <label key={cat.key} className="block space-y-1">
                <span className="text-[11px] font-medium text-[#475569]">
                  {cat.label} ({cat.maxPoints})
                </span>
                <input
                  type="number"
                  min={0}
                  max={cat.maxPoints}
                  step={0.1}
                  value={officialScores[cat.key] ?? ''}
                  onChange={(e) => updateOfficialScore(cat.key, cat.maxPoints, e.target.value)}
                  placeholder="—"
                  className="w-full px-2.5 py-1.5 text-xs font-mono tabular-nums border border-[#CBD5E1] rounded bg-white text-[#0F172A] focus:outline-none focus:border-[#0F4C81]"
                />
              </label>
            ))}
          </div>
        </div>
      )}

      <div className="bg-white border border-[#E2E8F0] rounded-md overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#E2E8F0] flex items-center justify-between gap-3">
          <h3 className="text-sm font-semibold text-[#0F172A]">Category breakdown</h3>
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
                <th className="py-2.5 px-3 font-medium text-right">Est.</th>
                <th className="py-2.5 px-3 font-medium text-right">Official</th>
                <th className="py-2.5 px-4 font-medium">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E2E8F0]">
              {sortedCategories.map((cat) => (
                <CategoryRow
                  key={cat.key}
                  category={cat}
                  officialScore={officialScores[cat.key]}
                  onSelect={() => setCategoryFilter(cat.key)}
                />
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="bg-white border border-[#E2E8F0] rounded-md overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#E2E8F0] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <h3 className="text-sm font-semibold text-[#0F172A]">Active alerts</h3>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter alerts by severity"
              value={severityFilter}
              onChange={(e) => setSeverityFilter(e.target.value as 'all' | 'critical' | 'warning')}
              className="px-2.5 py-1.5 text-xs border border-[#CBD5E1] rounded bg-white text-[#0F172A]"
            >
              <option value="all">All severities</option>
              <option value="critical">Critical</option>
              <option value="warning">Warning</option>
            </select>
            <select
              aria-label="Filter alerts by category"
              value={categoryFilter}
              onChange={(e) => setCategoryFilter(e.target.value as 'all' | AssessmentCategoryKey)}
              className="px-2.5 py-1.5 text-xs border border-[#CBD5E1] rounded bg-white text-[#0F172A]"
            >
              <option value="all">All categories</option>
              {sortedCategories.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {filteredAlerts.length === 0 ? (
          <div className="px-5 py-10 text-center text-xs text-[#64748B]">
            No issues detected.
          </div>
        ) : (
          <div className="divide-y divide-[#E2E8F0]">
            {filteredAlerts.map((alert) => (
              <div
                key={alert.id}
                className={`px-5 py-3.5 text-xs space-y-1 ${
                  alert.severity === 'critical'
                    ? 'bg-[#FEF2F2]/40'
                    : alert.severity === 'warning'
                      ? 'bg-[#FFFBEB]/40'
                      : ''
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2 font-medium text-[#0F172A]">
                    <span
                      className={
                        alert.severity === 'critical'
                          ? 'text-[#DC2626]'
                          : alert.severity === 'warning'
                            ? 'text-[#D97706]'
                            : 'text-[#475569]'
                      }
                    >
                      {INCIDENT_TYPE_LABELS[alert.type]}
                    </span>
                    <span className="text-[#CBD5E1]">·</span>
                    <span className="font-mono text-[#0F172A]">{alert.reference}</span>
                  </div>
                  <div className="font-mono tabular-nums text-[11px] text-[#64748B]">
                    {alert.hotelTime ? formatHotelClockShort(alert.hotelTime) : '—'}
                  </div>
                </div>
                <p className="text-[#0F172A]">{alert.message}</p>
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-1 text-[11px] text-[#475569]">
                  <div>
                    <span className="font-medium text-[#64748B]">Cause:</span>{' '}
                    {alert.rootCause}
                  </div>
                  <div>
                    <span className="font-medium text-[#64748B]">Next step:</span>{' '}
                    {alert.recommendedFix}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function CategoryRow({
  category: cat,
  officialScore,
  onSelect,
}: {
  category: CategoryPerformance;
  officialScore?: string;
  onSelect: () => void;
}) {
  return (
    <tr
      onClick={onSelect}
      className="hover:bg-[#F8FAFC] transition-colors cursor-pointer"
    >
      <td className="py-3 px-4 font-medium text-[#0F172A]">{cat.label}</td>
      <td className="py-3 px-3 text-right font-mono tabular-nums text-[#64748B]">
        {cat.maxPoints}
      </td>
      <td className="py-3 px-3 text-right font-mono tabular-nums text-[#16A34A] font-medium">
        {cat.successfulOperations}
      </td>
      <td
        className={`py-3 px-3 text-right font-mono tabular-nums ${
          cat.failedOperations > 0 ? 'text-[#DC2626] font-semibold' : 'text-[#64748B]'
        }`}
      >
        {cat.failedOperations}
      </td>
      <td className="py-3 px-3 text-right font-mono tabular-nums text-[#475569]">
        {cat.pendingTasks}
      </td>
      <td
        className={`py-3 px-3 text-right font-mono tabular-nums ${
          cat.missedDeadlines > 0 ? 'text-[#DC2626] font-semibold' : 'text-[#64748B]'
        }`}
      >
        {cat.missedDeadlines}
      </td>
      <td
        className={`py-3 px-3 text-right font-mono tabular-nums ${
          cat.validationFailures > 0 ? 'text-[#DC2626] font-semibold' : 'text-[#64748B]'
        }`}
      >
        {cat.validationFailures}
      </td>
      <td className="py-3 px-3 text-right font-mono tabular-nums text-[#0F172A]">
        {cat.estimatedPoints !== null ? cat.estimatedPoints.toFixed(1) : '—'}
        {cat.observedPassRatePct !== null && (
          <span className="ml-1 text-[10px] text-[#64748B]">
            ({cat.observedPassRatePct}%)
          </span>
        )}
      </td>
      <td className="py-3 px-3 text-right font-mono tabular-nums text-[#0F4C81] font-medium">
        {officialScore && officialScore.trim() !== '' ? officialScore : '—'}
      </td>
      <td className="py-3 px-4">
        <StatusText status={cat.status} />
      </td>
    </tr>
  );
}

function StatusText({ status }: { status: CategoryPerformance['status'] }) {
  if (status === 'healthy') {
    return <span className="text-[11px] font-medium text-[#16A34A] whitespace-nowrap">On track</span>;
  }
  if (status === 'at_risk') {
    return <span className="text-[11px] font-medium text-[#D97706] whitespace-nowrap">At risk</span>;
  }
  if (status === 'degraded') {
    return <span className="text-[11px] font-medium text-[#DC2626] whitespace-nowrap">Loss risk</span>;
  }
  return <span className="text-[11px] font-medium text-[#64748B] whitespace-nowrap">Pending</span>;
}

