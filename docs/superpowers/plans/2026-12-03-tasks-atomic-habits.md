# Atomic Habits Tasks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox syntax for tracking.

**Goal** — Match the supplied Atomic Habits HTML at `/tasks`, with persistent account data and isolated samples.

**Architecture** — Render the Atomic Habits content inside the shared authenticated Next.js layout, including the desktop sidebar and mobile navigation. Scope the reference styles to the task content and adapt its columns to the available width. The task APIs, sample browser storage, and `/tasks/details` remain available.

**Tech stack** — Next.js Route Handlers, PostgreSQL, Prisma, TypeScript, and Playwright.

## Constraints

- Match the Atomic Habits reference within the available content area on desktop and mobile.
- Keep existing account data and Telegram integration. Reset and clear affect sample data only.
- Use the account time zone for Today, Tomorrow, and streaks.

## Implementation

- [x] Add an additive migration for account identity, priority, the two-minute flag, habit stacking, and category color. Extend task services and validation without changing legacy callers. Add an account snapshot and an atomic, idempotent reflection shortcut.
- [x] Serve the reference markup and styles at the signed-in route. Use explicit account API operations for edits and an independent browser store for sample mode, with a way back to the account schedule.
- [x] Run task service tests and the existing detail workflow. Verify the new route with an authenticated test user, compare sample screenshots at 1440px and 390px with the same reference state, and confirm both sample controls leave account data unchanged.
