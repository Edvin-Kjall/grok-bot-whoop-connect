# Routine: Daily Morning Recovery & Training Briefing

> **Recommended schedule:** Daily at 7:30 AM (or right after your typical wake-up time).

---

## Instructions for Grok Bot

Run my daily WHOOP morning briefing:

1. Call `whoop_get_today` to get my latest recovery, last night's sleep, current/previous cycle strain, and recent workouts.
2. Call `whoop_get_recovery` for the last 14 days (using ISO-8601 `start` and `limit: 15`) so you can compare today's HRV (ms) and resting heart rate (bpm) against my 14-day personal average.
3. Deliver a concise morning briefing structured as:
   - **Readiness Verdict:** Recovery score (%), band (Green / Yellow / Red), and one-sentence call on today's training intensity.
   - **Key Biometrics vs. 14-Day Baseline:**
     - HRV (ms) — today vs. 14-day average (% delta)
     - Resting HR (bpm) — today vs. 14-day average
     - Sleep — total sleep duration, sleep performance %, sleep debt/need, and REM + SWS highlights
     - Yesterday's Strain & Recent Workouts
   - **Today's Game Plan:**
     - Recommended training intensity / target strain window
     - 1–2 specific recovery priorities (hydration, bedtime target, active recovery, or nap window)
4. If today's recovery is still `PENDING_SCORE` or my WHOOP hasn't synced yet, briefly note that and summarize yesterday's strain and my most recent scored recovery instead.
