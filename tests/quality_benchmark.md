# Optimizer quality benchmark

150 lineups per scenario. "default" = randomness 30%, min unique 1, max exposure 100%. "norand" = randomness 0%, min unique 2 (Classic) / 1 (Showdown), max exposure 60-70%. "constrained" = randomness 20%, min unique 3 (Classic) / 2, max exposure 40-50%, auto QB/CPT stack, DK Main ownership band 70-150%.
Optimum = exact optimum under the builder's own rules and settings, computed from the builder's constraint model (jsLPSolver with no noise; checked equal to HiGHS on the earlier data). Ref = exact sequential field from HiGHS (same rules, min unique vs every earlier lineup, exposure caps). Blank = lineup with a missing/unnamed player. Times are headless desktop Chromium.

| scenario | run | built | time s | optimum | top | top-10 avg | ref top-10 | field avg | blank | exposure over | min-unique pairs missed | below min salary |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| dkMain-default | before | 150/150 | 23.5 | 134.92 | 134.47 | 132.44 | 134.72 | 126.14 | 0 | 0 | 0 | 0 |
| dkMain-default | after | 150/150 | 35.4 | 134.92 | 134.92 | 133.04 | 134.72 | 126.50 | 0 | 0 | 0 | 0 |
| dkMain-norand | before | 150/150 | 28.6 | 134.92 | 134.53 | 133.53 | 134.65 | 128.28 | 0 | 0 | 21 | 0 |
| dkMain-norand | after | 150/150 | 51.4 | 134.92 | 134.92 | 133.84 | 134.65 | 128.60 | 0 | 0 | 9 | 0 |
| dkMain-constrained | before | 150/150 | 35.1 | 134.53 | 133.05 | 132.26 | 133.51 | 127.30 | 0 | 0 | 76 | 0 |
| dkMain-constrained | after | 150/150 | 72.6 | 134.53 | 134.53 | 133.05 | 133.51 | 127.17 | 0 | 0 | 40 | 0 |
| dkSd-default | before | 150/150 | 6.2 | 90.83 | 89.99 | 88.74 | 89.86 | 83.96 | 63 | 0 | 0 | 0 |
| dkSd-default | after | 150/150 | 10.8 | 90.83 | 89.99 | 88.83 | 89.86 | 83.73 | 0 | 0 | 0 | 0 |
| dkSd-norand | before | 150/150 | 6.5 | 90.83 | 89.99 | 89.04 | 89.86 | 82.96 | 89 | 0 | 0 | 0 |
| dkSd-norand | after | 150/150 | 13.5 | 90.83 | 89.91 | 88.15 | 89.86 | 81.57 | 0 | 0 | 0 | 0 |
| dkSd-constrained | before | 150/150 | 5.3 | 90.83 | 89.99 | 88.92 | 89.53 | 82.00 | 67 | 0 | 56 | 0 |
| dkSd-constrained | after | 150/150 | 17.4 | 90.83 | 89.99 | 88.81 | 89.53 | 82.21 | 0 | 0 | 10 | 0 |
| fdMain-default | before | 150/150 | 24.6 | 137.62 | 137.62 | 135.50 | 136.87 | 128.77 | 0 | 0 | 0 | 0 |
| fdMain-default | after | 150/150 | 37.0 | 137.62 | 137.62 | 135.31 | 136.87 | 128.77 | 0 | 0 | 0 | 0 |
| fdMain-norand | before | 150/150 | 30.4 | 137.62 | 137.62 | 135.83 | - | 129.88 | 0 | 0 | 29 | 0 |
| fdMain-norand | after | 150/150 | 45.9 | 137.62 | 137.62 | 136.01 | - | 130.04 | 0 | 0 | 28 | 4 |
| fdMain-constrained | before | 150/150 | 31.2 | 137.62 | 137.62 | 135.80 | 135.97 | 128.65 | 0 | 0 | 210 | 0 |
| fdMain-constrained | after | 150/150 | 45.2 | 137.62 | 137.62 | 136.19 | 135.97 | 128.46 | 0 | 0 | 170 | 0 |
| fdSg-default | before | 143/150 | 4.6 | 97.91 | 97.91 | 96.35 | - | 89.06 | 73 | 0 | 0 | 0 |
| fdSg-default | after | 147/150 | 18.5 | 97.91 | 97.91 | 95.69 | - | 87.98 | 0 | 0 | 0 | 0 |
| fdSg-norand | before | 146/150 | 4.3 | 97.91 | 97.91 | 97.34 | - | 87.63 | 97 | 0 | 0 | 0 |
| fdSg-norand | after | 146/150 | 67.5 | 97.91 | 97.91 | 95.61 | - | 85.79 | 0 | 0 | 0 | 0 |
| fdSg-constrained | before | 148/150 | 4.0 | 97.91 | 97.91 | 97.11 | - | 86.47 | 81 | 0 | 42 | 0 |
| fdSg-constrained | after | 149/150 | 21.2 | 97.91 | 97.91 | 95.68 | - | 86.29 | 0 | 4 | 26 | 0 |

141 vs 133.5 investigation: the first solve of DK Main reported objective 141.04, but its chosen players summed to 133.54 true projection. Cause: Classic big-field recipe adds +2.5 to opposing-RB bring-back candidates once per team, so every RB got +2.5 (3 RBs x 2.5 = 7.5; 133.54 + 7.5 = 141.04). Removed in this PR; DK Main norand top went 134.53 -> 134.92 (exact optimum).
