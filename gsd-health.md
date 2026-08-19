GSD Directory Health Report

### ⚠ NEEDS-HUMAN (4 issues)

1.  Orphan milestone DB rows: M006, M013, M014

- What: These milestones have rows in the DB but no corresponding directories on disk.
- Impact: M006 is marked complete with all slices done but no milestone directory — doctor history reports it's stuck in "completing-milestone" phase with missing SUMMARY.md. M013 and M014 are active/queued
  with no ROADMAP.md.
- Fix: Run /gsd sync or /gsd doctor --fix to re-render missing milestone artifacts from DB. If M013/M014 are duplicates (they share the same title "Sostituzione Docker con Qdrant nativo gestito"), consider  
  closing one.

2.  Duplicate milestone: M012 and M013

- What: Both have the identical title "Sostituzione Docker con Qdrant nativo gestito" and both are active with 5 empty pending slices.
- Impact: Confusing state — two milestones doing the same thing.
- Fix: Decide which to keep. Close/delete the other. M013 was created more recently (Aug 19 vs Jul 24), so M012 may be the original.

3.  Empty queued milestone: M014

- What: M014 has status: "queued", an empty title, and zero slices.
- Impact: Dead milestone taking up ID space.
- Fix: Either populate it with a goal and slices, or close it.

4.  Stale uncommitted .gitignore change

- What: M .gitignore — tracked file modified but not committed.
- Impact: Blocks GSD snapshot creation (per doctor-history).
- Fix: Commit or discard the change.

────────────────────────────────────────────────────────────────────────────────

### 🔧 AUTO-FIXABLE (5 issues)

5.  Stale projection temp files

- Files: .gsd/.gsd-projection-tmp-c3e66052-4339-4c75-bafa-e22900f6695e (4.9 KB) and .gsd/.gsd-projection-tmp-c3e66052-4339-4c75-bafa-e22900f6695e.replaced (0 bytes)
- What: Leftover from a projection operation on Aug 14 that didn't clean up.
- Fix: Delete both files.

6.  Missing ROADMAP.md for M013 and M014

- What: Doctor history reports missing_roadmap errors for both milestones.
- Impact: Milestones can't be properly tracked or displayed.
- Fix: Run /gsd sync or gsd doctor --fix to re-render from DB.

7.  Stale quarantine projections (7 files)

- What: 7 orphaned projection files in .gsd/quarantine/projections/ from Aug 19 (M013/M014 sync attempts).
- Impact: No functional impact, just disk waste.
- Fix: Delete the quarantine projection directories.

8.  Stale runtime unit file

- File: .gsd/runtime/units/reactive-execute-M011-S01-reactive+T02,T03.json
- What: References a finalized reactive-execute unit from M011 (complete milestone).
- Fix: Delete — no longer needed.

9.  Uncommitted WAL file (1.4 MB)

- What: .gsd/gsd.db-wal is 1.4 MB and not checkpointed into the main DB.
- Impact: Slightly larger DB, risk of WAL bloat.

9.  Uncommitted WAL file (1.4 MB)

- What: .gsd/gsd.db-wal is 1.4 MB and not checkpointed into the main DB.
- Impact: Slightly larger DB, risk of WAL bloat.
- Fix: Run gsd_checkpoint_db to flush WAL into main DB.

────────────────────────────────────────────────────────────────────────────────

### ℹ️ INFORMATIONAL (3 items)

10. Multiple DB backups (3 files, ~135 MB total)

- gsd.db.backup-v29 (42 MB), gsd.db.backup-v31 (43 MB), gsd.db.backup-v46 (43 MB)
- Old backups taking ~130 MB. Safe to remove if you have a recent backup.

11. GitNexus index stale

- KNOWLEDGE.md shows REPO_NAME (0 symbols, 0 relationships, 0 execution flows) — the index hasn't been run.
- Fix: Run npx gitnexus analyze

12. Empty .gsd/milestones/ directory

- The directory exists but is empty. Milestone artifacts live in .gsd/phases/ instead. This appears intentional by the project's structure.

────────────────────────────────────────────────────────────────────────────────

### Summary

┌───────────────┬───────┬──────────────────────────────────────────────────────────────┐  
 │ Severity │ Count │ Action │  
 ├───────────────┼───────┼──────────────────────────────────────────────────────────────┤  
 │ Needs Human │ 4 │ Review duplicates (M012/M013), close M014, commit .gitignore │  
 ├───────────────┼───────┼──────────────────────────────────────────────────────────────┤  
 │ Auto-Fixable │ 5 │ Cleanup temp files, stale artifacts, checkpoint WAL │  
 ├───────────────┼───────┼──────────────────────────────────────────────────────────────┤  
 │ Informational │ 3 │ DB backups, stale GitNexus index │  
 └───────────────┴───────┴──────────────────────────────────────────────────────────────┘
