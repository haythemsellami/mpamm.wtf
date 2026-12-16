//! The REST aggregations over the fill window: the leaderboard and the
//! markout curves, as pure functions over rows the caller has already read.
//!
//! They answer exactly as the TypeScript service did, down to tie order and
//! rounding (checked against its recorded answers in `tests/golden.json`).
//! That is why the code keeps a few JavaScript habits the port would
//! otherwise drop: maps iterate in insertion order (`indexmap`), sorts are
//! stable with the TS comparators' numeric results (`js::cmp`), and rounding
//! is `Math.round`'s, which takes a negative half toward +∞ where
//! `f64::round` takes it away from zero (`js::round`).
//!
//! Both stream: [`LeaderboardBuilder`] and [`CurvesBuilder`] take a window's
//! rows one at a time, borrowed (the service hands them straight from the
//! SQLite rows it steps), and the slice functions are those builders run
//! over a slice. The leaderboard's first pass runs as rows arrive and its
//! second over a compact copy of them; the curves hold one timestamp's run.
//! The swap feeds keep their best `cap` rows as rows stream by, which keeps
//! the same rows as a full stable sort's first `cap`: a row only ever drops
//! out once `cap` better-or-earlier rows beat it.

pub mod curves;
pub mod js;
pub mod leaderboard;

pub use curves::{
    compute_markout_curves, curve_complete, curve_mark_ms, curve_points, route_of, CurveRow, CurveRowRef,
    CurvesBuilder, RouteLeg,
};
pub use leaderboard::{compute_leaderboard, LbRow, LbRowRef, LeaderboardBuilder};
