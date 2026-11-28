export type CalendarSeat = "available" | "booked" | "blocked" | "yours";

export interface CalendarSnapshot {
    today: string;
    first: string;
    last: string;
    signedIn: boolean;
    canReset: boolean;
    resetRequiresCode?: boolean;
    isolatedDemo?: boolean;
    horizon: number;
    duration: number;
    step: number;
    intervals: { start: string; end: string }[];
    seats: string[];
    days: Record<string, Record<string, Record<string, CalendarSeat>>>;
    dailySeats: CalendarSnapshot["days"];
    bookings: { id: string; start: string; end: string; pair: string }[];
}
