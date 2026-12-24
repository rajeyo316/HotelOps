import React, { useMemo, useState } from 'react';
import { BookingState } from '../shared/types.ts';
import { diffHotelMinutes, formatHotelClockShort, formatRemainingMinutes } from '../shared/time.ts';
import { Search } from 'lucide-react';

interface ArrivalsViewProps {
  bookings: BookingState[];
  hotelTime: string | null;
}

type BookingFilter = 'all' | 'arrived' | 'confirmed' | 'checked_in' | 'comments' | 'cancelled';

export function ArrivalsView({ bookings, hotelTime }: ArrivalsViewProps) {
  const [filter, setFilter] = useState<BookingFilter>('all');
  const [search, setSearch] = useState('');

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return bookings.filter((b) => {
      if (filter === 'arrived' && b.status !== 'arrived') return false;
      if (filter === 'confirmed' && b.status !== 'confirmed') return false;
      if (filter === 'checked_in' && b.status !== 'checked_in') return false;
      if (filter === 'comments' && !b.comment.trim() && !b.requirements.stepFreeRequired) {
        return false;
      }
      if (filter === 'cancelled' && b.status !== 'cancelled' && b.status !== 'left') {
        return false;
      }
      if (!q) return true;
      return (
        b.guestName.toLowerCase().includes(q) ||
        b.bookingId.toLowerCase().includes(q) ||
        b.comment.toLowerCase().includes(q) ||
        (b.assignedRoom ?? '').toLowerCase().includes(q)
      );
    });
  }, [bookings, filter, search]);

  const filterTabs: Array<{ key: BookingFilter; label: string }> = [
    { key: 'all', label: 'All' },
    { key: 'arrived', label: 'Waiting' },
    { key: 'confirmed', label: 'Expected' },
    { key: 'checked_in', label: 'In house' },
    { key: 'comments', label: 'Special requests' },
    { key: 'cancelled', label: 'Cancelled' },
  ];

  function statusLabel(status: BookingState['status']): string {
    switch (status) {
      case 'arrived':
        return 'Waiting';
      case 'confirmed':
        return 'Expected';
      case 'checked_in':
        return 'In house';
      case 'checked_out':
        return 'Checked out';
      case 'cancelled':
        return 'Cancelled';
      case 'left':
        return 'Left';
    }
  }

  function statusColor(status: BookingState['status']): string {
    switch (status) {
      case 'arrived':
        return 'text-[#D97706] font-medium';
      case 'checked_in':
        return 'text-[#16A34A] font-medium';
      case 'cancelled':
      case 'left':
        return 'text-[#DC2626]';
      default:
        return 'text-[#475569]';
    }
  }

  return (
    <div className="space-y-5">
      <div className="bg-white border border-[#E2E8F0] rounded-md px-5 py-3.5 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1 p-1 bg-[#F1F5F9] rounded-md">
          {filterTabs.map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setFilter(t.key)}
              className={`px-3 py-1 text-xs font-medium rounded transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                filter === t.key
                  ? 'bg-white text-[#0F172A] shadow-sm'
                  : 'text-[#64748B] hover:text-[#0F172A]'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        <div className="relative w-full lg:w-64">
          <Search className="w-3.5 h-3.5 text-[#94A3B8] absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search bookings…"
            className="w-full pl-8 pr-3 py-1.5 text-xs border border-[#E2E8F0] rounded-md bg-white text-[#0F172A] focus:outline-none focus:border-[#0F4C81]"
          />
        </div>
      </div>

      <div className="bg-white border border-[#E2E8F0] rounded-md overflow-hidden">
        {filtered.length === 0 ? (
          <div className="px-6 py-16 text-center text-sm text-[#64748B]">
            {bookings.length === 0 ? 'Awaiting hotel data.' : 'No matching bookings.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-[#F8FAFC] border-b border-[#E2E8F0] text-[#64748B]">
                <tr>
                  <th className="text-left font-medium px-5 py-3">Guest</th>
                  <th className="text-left font-medium px-4 py-3">Status</th>
                  <th className="text-left font-medium px-4 py-3">Room</th>
                  <th className="text-left font-medium px-4 py-3">Requests</th>
                  <th className="text-right font-medium px-5 py-3">Due / ETA</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E2E8F0]">
                {filtered.map((b) => {
                  const rem =
                    b.status === 'arrived' && b.waitDeadline
                      ? diffHotelMinutes(hotelTime, b.waitDeadline)
                      : null;
                  const reqs = b.requirements;
                  const hasConstraints =
                    reqs.stepFreeRequired ||
                    reqs.mandatoryFloor !== null ||
                    reqs.mandatoryMinRoomType !== null ||
                    reqs.preferQuiet ||
                    reqs.preferHighFloor ||
                    reqs.preferLowFloor ||
                    reqs.preferredFloors.length > 0 ||
                    reqs.unsupportedRequests.length > 0;

                  const notes: Array<{ text: string; tone?: string }> = [];
                  if (reqs.stepFreeRequired) {
                    notes.push({ text: 'Step-free (Floor 1)', tone: 'font-semibold text-[#DC2626]' });
                  }
                  if (reqs.mandatoryFloor !== null && !reqs.stepFreeRequired) {
                    notes.push({
                      text: `Floor ${reqs.mandatoryFloor}`,
                      tone: 'font-semibold text-[#DC2626]',
                    });
                  }
                  if (reqs.mandatoryMinRoomType) {
                    notes.push({
                      text: `Min. ${reqs.mandatoryMinRoomType}`,
                      tone: 'font-medium text-[#0F4C81]',
                    });
                  }
                  if (reqs.preferQuiet) notes.push({ text: 'Quiet' });
                  if (reqs.preferHighFloor) notes.push({ text: 'High floor' });
                  if (reqs.preferLowFloor) notes.push({ text: 'Low floor' });
                  if (reqs.preferredFloors.length > 0) {
                    notes.push({ text: `Floor ${reqs.preferredFloors.join(', ')}` });
                  }
                  if (reqs.unsupportedRequests.length > 0) {
                    notes.push({
                      text: `Unavailable: ${reqs.unsupportedRequests.join(', ')}`,
                      tone: 'text-[#D97706]',
                    });
                  }

                  return (
                    <tr key={b.bookingId} className="hover:bg-[#F8FAFC] align-top">
                      <td className="px-5 py-3 whitespace-nowrap">
                        <div className="font-medium text-[#0F172A] text-[13px]">{b.guestName}</div>
                        <div className="font-mono text-[11px] text-[#64748B] mt-0.5">
                          {b.bookingId}
                        </div>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <span className={statusColor(b.status)}>{statusLabel(b.status)}</span>
                      </td>
                      <td className="px-4 py-3 whitespace-nowrap">
                        <div className="font-mono text-[#0F172A] tabular-nums">
                          {b.assignedRoom ? `Room ${b.assignedRoom}` : 'Unassigned'}
                        </div>
                        <div className="text-[11px] text-[#64748B] capitalize mt-0.5">
                          {b.requestedType} · {b.partySize}
                        </div>
                      </td>
                      <td className="px-4 py-3 max-w-md">
                        {b.comment || hasConstraints ? (
                          <div className="space-y-1">
                            {b.comment && (
                              <p className="text-[#0F172A]">“{b.comment}”</p>
                            )}
                            {notes.length > 0 && (
                              <div className="text-[11px] text-[#475569] flex flex-wrap gap-x-2 gap-y-0.5">
                                {notes.map((n, i) => (
                                  <span key={i} className={n.tone}>
                                    {i > 0 && <span className="text-[#CBD5E1] mr-2">·</span>}
                                    {n.text}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span className="text-[#94A3B8]">—</span>
                        )}
                      </td>
                      <td className="px-5 py-3 text-right whitespace-nowrap">
                        {b.status === 'arrived' && b.waitDeadline ? (
                          <div
                            className={`font-mono tabular-nums ${
                              rem !== null && rem <= 10
                                ? 'text-[#DC2626] font-semibold'
                                : 'text-[#D97706]'
                            }`}
                          >
                            {formatHotelClockShort(b.waitDeadline)} ·{' '}
                            {formatRemainingMinutes(rem)}
                          </div>
                        ) : b.expectedArrival ? (
                          <div className="font-mono tabular-nums text-[#475569]">
                            {formatHotelClockShort(b.expectedArrival)}
                          </div>
                        ) : (
                          <span className="text-[#94A3B8]">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
