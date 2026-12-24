import React from 'react';
import { NoticeState, ProposedNoticeAction } from '../shared/types.ts';
import { diffHotelMinutes, formatHotelClockShort, formatRemainingMinutes } from '../shared/time.ts';

interface NoticesViewProps {
  notices: NoticeState[];
  hotelTime: string | null;
  onExecuteAction: (noticeId: string, actionId: string) => Promise<void>;
  onDismissAction: (noticeId: string, actionId: string) => Promise<void>;
}

export function NoticesView({
  notices,
  hotelTime,
  onExecuteAction,
  onDismissAction,
}: NoticesViewProps) {
  if (notices.length === 0) {
    return (
      <div className="bg-white border border-[#E2E8F0] rounded-md px-6 py-16 text-center text-sm text-[#64748B]">
        No active notices.
      </div>
    );
  }

  function renderVerdictLabel(act: ProposedNoticeAction) {
    if (act.verdict === 'safe_auto') {
      return <span className="text-xs font-medium text-[#16A34A]">Auto-approved</span>;
    }
    if (act.verdict === 'paused_risky') {
      return <span className="text-xs font-medium text-[#D97706]">Approval required</span>;
    }
    return <span className="text-xs font-medium text-[#DC2626]">Blocked</span>;
  }

  return (
    <div className="space-y-6">
      {notices.map((notice) => {
        const rem = notice.deadline
          ? diffHotelMinutes(hotelTime, notice.deadline)
          : null;
        const isResolved = notice.status === 'resolved';
        return (
          <div
            key={notice.noticeId}
            className="bg-white border border-[#E2E8F0] rounded-md overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-[#E2E8F0] bg-[#F8FAFC] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div className="space-y-0.5">
                <div className="flex items-center gap-2 text-sm font-semibold text-[#0F172A]">
                  <span>Operational notice</span>
                  <span className="font-mono text-xs font-normal text-[#64748B]">
                    {notice.noticeId}
                  </span>
                </div>
                <div className="text-xs text-[#64748B]">
                  <span className="font-mono tabular-nums">
                    {formatHotelClockShort(notice.receivedAt)}
                  </span>
                  <span className="mx-1.5 text-[#CBD5E1]">·</span>
                  <span
                    className={`font-medium capitalize ${
                      isResolved ? 'text-[#16A34A]' : 'text-[#DC2626]'
                    }`}
                  >
                    {notice.status.replace(/_/g, ' ')}
                  </span>
                </div>
              </div>

              {notice.deadline && (
                <div className="text-right font-mono tabular-nums shrink-0">
                  <div className="text-[11px] font-sans text-[#64748B]">Deadline</div>
                  <div
                    className={`text-sm font-semibold ${
                      rem !== null && rem <= 30 ? 'text-[#DC2626]' : 'text-[#D97706]'
                    }`}
                  >
                    {formatHotelClockShort(notice.deadline)} · {formatRemainingMinutes(rem)}
                  </div>
                </div>
              )}
            </div>

            <div className="p-5 space-y-5">
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-[#64748B]">Notice</div>
                <p className="text-sm text-[#0F172A] bg-[#F8FAFC] border border-[#E2E8F0] rounded-md px-4 py-3 whitespace-pre-wrap">
                  {notice.text}
                </p>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 py-3 border-y border-[#E2E8F0] text-xs">
                <div>
                  <div className="text-[#64748B]">Affected rooms</div>
                  <div className="mt-1 font-mono text-[#0F172A]">
                    {notice.affectedRooms.length > 0 ? notice.affectedRooms.join(', ') : 'None'}
                  </div>
                </div>
                <div>
                  <div className="text-[#64748B]">Affected bookings</div>
                  <div className="mt-1 font-mono text-[#0F172A]">
                    {notice.affectedBookings.length > 0
                      ? notice.affectedBookings.join(', ')
                      : 'None'}
                  </div>
                </div>
                <div>
                  <div className="text-[#64748B]">Constraints</div>
                  <div className="mt-1 text-[#0F172A]">
                    {notice.constraints.length > 0 ? notice.constraints.join(' · ') : 'None'}
                  </div>
                </div>
              </div>

              <div className="space-y-2.5">
                <div className="text-xs font-medium text-[#64748B]">Action plan</div>

                <div className="divide-y divide-[#E2E8F0] border border-[#E2E8F0] rounded-md">
                  {notice.proposedActions.map((act) => (
                    <div
                      key={act.id}
                      className="px-4 py-3.5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3"
                    >
                      <div className="space-y-1 min-w-0">
                        <div className="flex flex-wrap items-center gap-2 text-sm">
                          <span className="font-medium text-[#0F172A]">
                            {act.description}
                          </span>
                          <span className="text-[#CBD5E1]">·</span>
                          {renderVerdictLabel(act)}
                        </div>
                        <p className="text-xs text-[#64748B]">{act.reason}</p>
                        {act.validationNotes.length > 0 && (
                          <p className="text-[11px] text-[#475569]">
                            {act.validationNotes.join(' · ')}
                          </p>
                        )}
                        {act.resultMessage && (
                          <p
                            className={`text-[11px] font-medium ${
                              act.status === 'failed'
                                ? 'text-[#DC2626]'
                                : 'text-[#16A34A]'
                            }`}
                          >
                            {act.resultMessage}
                          </p>
                        )}
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {act.status === 'pending' && act.verdict !== 'rejected_invalid' ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void onExecuteAction(notice.noticeId, act.id)}
                              className="px-3 py-1.5 text-xs font-medium bg-[#0F4C81] text-white rounded-md hover:bg-[#0B3A63] cursor-pointer whitespace-nowrap"
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => void onDismissAction(notice.noticeId, act.id)}
                              className="px-3 py-1.5 text-xs font-medium border border-[#E2E8F0] bg-white text-[#475569] rounded-md hover:bg-[#F8FAFC] cursor-pointer whitespace-nowrap"
                            >
                              Dismiss
                            </button>
                          </>
                        ) : (
                          <span className="text-xs font-medium capitalize text-[#64748B]">
                            {act.status}
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

