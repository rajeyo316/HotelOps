import React from 'react';
import { HousekeepingJob, MaintenanceJob } from '../shared/types.ts';
import { diffHotelMinutes, formatHotelClockShort, formatRemainingMinutes } from '../shared/time.ts';

interface QueuesViewProps {
  housekeepingQueue: HousekeepingJob[];
  maintenanceQueue: MaintenanceJob[];
  activeCleaners: number;
  maxCleaners: number;
  activeRepairs: number;
  maxRepairs: number;
  hotelTime: string | null;
  onDispatchClean: (room: string) => Promise<void>;
  onDispatchRepair: (room: string, issue?: string) => Promise<void>;
}

export function QueuesView({
  housekeepingQueue,
  maintenanceQueue,
  activeCleaners,
  maxCleaners,
  activeRepairs,
  maxRepairs,
  hotelTime,
  onDispatchClean,
  onDispatchRepair,
}: QueuesViewProps) {
  return (
    <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 items-start">
      <div className="bg-white border border-[#E2E8F0] rounded-md overflow-hidden">
        <div className="px-5 py-4 border-b border-[#E2E8F0] flex items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-[#0F172A]">Housekeeping</h2>
            <p className="text-xs text-[#64748B] mt-0.5">4h turnaround</p>
          </div>
          <div className="text-sm font-mono font-semibold tabular-nums text-[#0F4C81]">
            {activeCleaners} / {maxCleaners} active
          </div>
        </div>

        {housekeepingQueue.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-[#64748B]">
            No rooms queued.
          </div>
        ) : (
          <div className="divide-y divide-[#E2E8F0]">
            {housekeepingQueue.map((job) => {
              const rem =
                job.status !== 'done'
                  ? diffHotelMinutes(hotelTime, job.deadline)
                  : null;
              return (
                <div
                  key={`${job.room}-${job.dirtySince}`}
                  className="px-5 py-3.5 flex items-start justify-between gap-4 hover:bg-[#F8FAFC]"
                >
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex items-center gap-2 text-sm">
                      <span className="font-mono font-semibold tabular-nums text-[#0F172A]">
                        Room {job.room}
                      </span>
                      <span className="text-[#CBD5E1]">·</span>
                      <span
                        className={`text-xs font-medium capitalize ${
                          job.status === 'in_progress'
                            ? 'text-[#0F4C81]'
                            : job.status === 'done'
                              ? 'text-[#16A34A]'
                              : 'text-[#D97706]'
                        }`}
                      >
                        {job.status.replace(/_/g, ' ')}
                      </span>
                    </div>
                    <div className="text-xs text-[#64748B] truncate">
                      {job.priorityReason}
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-[#64748B]">
                      Dirty {formatHotelClockShort(job.dirtySince)}
                      {job.status === 'in_progress' && job.expectedFinish
                        ? ` · Finish ${formatHotelClockShort(job.expectedFinish)}`
                        : job.status === 'done' && job.finishedAt
                          ? ` · Done ${formatHotelClockShort(job.finishedAt)}`
                          : ''}
                    </div>
                  </div>

                  <div className="text-right shrink-0 space-y-1.5">
                    {job.status !== 'done' && (
                      <div
                        className={`font-mono text-xs tabular-nums ${
                          rem !== null && rem <= 30
                            ? 'text-[#DC2626] font-semibold'
                            : 'text-[#D97706]'
                        }`}
                      >
                        Due {formatHotelClockShort(job.deadline)} ·{' '}
                        {formatRemainingMinutes(rem)}
                      </div>
                    )}
                    {job.status === 'queued' && (
                      <button
                        type="button"
                        disabled={activeCleaners >= maxCleaners}
                        onClick={() => void onDispatchClean(job.room)}
                        className="px-2.5 py-1 text-xs font-medium bg-[#0F4C81] text-white rounded-md hover:bg-[#0B3A63] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                      >
                        Start clean
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="bg-white border border-[#E2E8F0] rounded-md overflow-hidden">
        <div className="px-5 py-4 border-b border-[#E2E8F0] flex items-center justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-[#0F172A]">Maintenance</h2>
            <p className="text-xs text-[#64748B] mt-0.5">2h response</p>
          </div>
          <div className="text-sm font-mono font-semibold tabular-nums text-[#0F4C81]">
            {activeRepairs} / {maxRepairs} active
          </div>
        </div>

        {maintenanceQueue.length === 0 ? (
          <div className="px-6 py-12 text-center text-sm text-[#64748B]">
            No repairs queued.
          </div>
        ) : (
          <div className="divide-y divide-[#E2E8F0]">
            {maintenanceQueue.map((job) => {
              const rem =
                job.status === 'queued'
                  ? diffHotelMinutes(hotelTime, job.deadline)
                  : null;
              return (
                <div
                  key={job.id}
                  className="px-5 py-3.5 flex items-start justify-between gap-4 hover:bg-[#F8FAFC]"
                >
                  <div className="space-y-0.5 min-w-0">
                    <div className="flex items-center gap-2 text-sm">
                      <span className="font-mono font-semibold tabular-nums text-[#0F172A]">
                        Room {job.room}
                      </span>
                      <span className="text-[#CBD5E1]">·</span>
                      <span
                        className={`text-xs font-medium capitalize ${
                          job.status === 'in_progress'
                            ? 'text-[#0F4C81]'
                            : job.status === 'done'
                              ? 'text-[#16A34A]'
                              : job.urgent
                                ? 'text-[#DC2626]'
                                : 'text-[#D97706]'
                        }`}
                      >
                        {job.status.replace(/_/g, ' ')}
                        {job.urgent && job.status === 'queued' ? ' (urgent)' : ''}
                      </span>
                    </div>
                    <div className="text-xs text-[#475569]">{job.issue}</div>
                    <div className="text-[11px] font-mono tabular-nums text-[#64748B]">
                      Reported {formatHotelClockShort(job.reportedAt)}
                      {job.status === 'in_progress' && job.expectedFinish
                        ? ` · Finish ${formatHotelClockShort(job.expectedFinish)}`
                        : job.status === 'done' && job.finishedAt
                          ? ` · Done ${formatHotelClockShort(job.finishedAt)}`
                          : ''}
                    </div>
                  </div>

                  <div className="text-right shrink-0 space-y-1.5">
                    {job.status === 'queued' && (
                      <>
                        <div
                          className={`font-mono text-xs tabular-nums ${
                            rem !== null && rem <= 20
                              ? 'text-[#DC2626] font-semibold'
                              : 'text-[#D97706]'
                          }`}
                        >
                          Due {formatHotelClockShort(job.deadline)} ·{' '}
                          {formatRemainingMinutes(rem)}
                        </div>
                        <button
                          type="button"
                          disabled={activeRepairs >= maxRepairs}
                          onClick={() => void onDispatchRepair(job.room, job.issue)}
                          className="px-2.5 py-1 text-xs font-medium bg-[#0F4C81] text-white rounded-md hover:bg-[#0B3A63] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                        >
                          Assign tech
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

