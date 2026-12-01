import test from 'node:test';
import assert from 'node:assert/strict';
import { findRankedPlan } from '../_site/ranked-search.js';
import { recipeNoPlanMessage } from '../_site/solver-status.js';
import { translateEnglish } from '../_site/english.js';

// Reproduce the RV21 solver responses without a wall-clock-dependent MIP test.
// The first column supplies wood. The fixed raw allocation sells at 4 after its
// rates are repriced for coins. A different processing allocation earns 10.
async function search(firstCoinBound, retryStatus = 'optimal') {
    const calls = [], floors = [], checkpoints = [];
    const measures = { wood: [[[0, 1]], 0], coins: [[[1, 1]], 0] };
    let target, reply, presolve, seeded = false;
    const raw = [1, 1], processed = [1, 10];
    const statuses = { optimal: 7, timeLimit: 13, interrupted: 17 };
    const model = {
        getDimensions: () => ({ numCols: 2 }), getColName: i => 'x' + i,
        changeColsCost(_, costs) { target = costs[0] ? 'wood' : 'coins'; },
        addRow(lower, _, terms) { floors.push([lower, terms]); },
        setSolution() { seeded = true; }, clearSolver() { seeded = false; },
        options: { set(key, value) {
            if (typeof key === 'object') presolve = key.presolve;
            if (key === 'presolve') presolve = value;
        } },
        zeroAllClocks() {}, dispose() {},
        run() {
            calls.push({ target, presolve, seeded, floors: structuredClone(floors) });
            seeded = false;
            reply = target === 'wood' ? { values: raw, bound: 1 }
                : presolve === 'off' ? { values: raw, bound: firstCoinBound }
                : retryStatus === 'optimal' ? { values: processed, bound: 10 } : {};
            return { modelStatus: reply.values ? statuses.optimal : statuses[retryStatus] };
        },
        info: { get: key => key === 'primal_solution_status' ? Number(Boolean(reply.values)) : 0 },
        getSolution: () => ({ colValue: reply.values }), getObjectiveValue: () => reply.bound,
    };
    const pkg = {
        ranked_problem: () => JSON.stringify({ lp: 'test', measures, variables: 2, buildings: [], coverage_rows: [] }),
        exact_plan(_, stageJson, solutionJson) {
            const stage = JSON.parse(stageJson), { values } = JSON.parse(solutionJson);
            for (const [name, lower] of stage.floors) {
                assert.equal(name, 'wood'); assert(values[0] >= lower);
            }
            const coins = stage.ranked_goal === 'wood' ? 1 : values[1] === 10 ? 10 : 4;
            return JSON.stringify({ success: true, rate_per_second: coins, ranked_scores: { wood: values[0], coins } });
        },
    };
    const highs = { createModel: () => model, infinity: Infinity,
        constants: { modelStatus: statuses, solutionStatus: { feasible: 1 }, callbackType: { mipImprovingSolution: 4 } } };
    const { plan } = await findRankedPlan(pkg, { production_mode: 'flexible' }, ['wood'], 'coins', {
        solver: async () => highs, seconds: 60, deadline: performance.now() + 60_000,
        step() {}, checkpoint(p) { checkpoints.push(p.rate_per_second); }, remember() {},
    });
    return { plan, calls, checkpoints };
}

test('a false optimal raw-sale bound restarts the same coin stage with identical floors and no warm start', async () => {
    const { plan, calls } = await search(1);
    assert.deepEqual(calls.map(c => [c.target, c.presolve]), [['wood','off'], ['coins','off'], ['coins','on']]);
    assert.equal(calls[2].seeded, false);
    assert.deepEqual(calls[1].floors, [[3600, { indices: [0], values: [3600] }]]);
    assert.deepEqual(calls[2].floors, calls[1].floors);
    assert.equal(plan.rate_per_second, 10);
    assert.deepEqual(plan.search_status.stages, [['wood',1], ['coins',10]]);
});

test('when the retry times out the checked sale plan survives and is reported as unproven', async () => {
    const { plan, checkpoints } = await search(1, 'timeLimit');
    assert(checkpoints.includes(4));
    assert.equal(plan.rate_per_second, 4);
    assert.equal(plan.proven_optimal, false);
    assert.equal(plan.search_status.termination, 'time_limit');
});

test('a verified raw-sale result matching the solver bound needs no recovery', async () => {
    const { plan, calls } = await search(4);
    assert.equal(calls.length, 2);
    assert.equal(plan.rate_per_second, 4);
});

test('a prior objective cannot turn positive recipe production into a false zero optimum', async () => {
    const recipe = 'recipe:drink';
    const goals = ['wood', recipe, 'coins'];
    const measures = Object.fromEntries(goals.map((goal, i) => [goal, [[[i, 1]], 0]]));
    const floorRows = [], checkpoints = [];
    let goal, cachedGoal = null, seeded = false, values;
    const model = {
        getDimensions: () => ({ numCols: 3 }), getColName: i => 'x' + i,
        changeColsCost(_, costs) { goal = goals[costs.findIndex(c => c > 0)]; },
        addRow(lower, _, terms) { floorRows.push({ lower, terms }); },
        setSolution() { seeded = true; },
        clearSolver() { cachedGoal = null; seeded = false; },
        options: { set() {} }, zeroAllClocks() {}, dispose() {},
        run() {
            // Reproduce the bundled solver's stale-start failure: its returned
            // bound agrees with its zero-output incumbent, so score checking
            // alone cannot detect the missed positive production allocation.
            const stale = cachedGoal !== null || seeded;
            values = goal === 'wood' ? [1, 0, 0]
                : goal === recipe ? [1, stale ? 0 : 2, 0]
                : [1, stale ? 0 : 2, 3];
            cachedGoal = goal;
            return { modelStatus: 7 };
        },
        info: { get: key => key === 'primal_solution_status' ? 1 : 0 },
        getSolution: () => ({ colValue: values }),
        getObjectiveValue: () => values[goals.indexOf(goal)],
    };
    const pkg = {
        ranked_problem: () => JSON.stringify({ lp: 'fixture', variables: 3, measures, buildings: [], coverage_rows: [] }),
        exact_plan(_, stageJson, solutionJson) {
            const stage = JSON.parse(stageJson), { values } = JSON.parse(solutionJson);
            const scores = Object.fromEntries(goals.map((name, i) => [name, values[i]]));
            assert(stage.floors.every(([name, floor]) => scores[name] >= floor));
            return JSON.stringify({ success: true, rate_per_second: scores.coins, ranked_scores: scores });
        },
    };
    const highs = { createModel: () => model, infinity: Infinity,
        constants: { modelStatus: { optimal: 7, timeLimit: 13, interrupted: 17 },
            solutionStatus: { feasible: 1 }, callbackType: { mipImprovingSolution: 4 } } };
    const found = await findRankedPlan(pkg, { production_mode: 'single' }, ['wood', recipe], 'coins', {
        seconds: 60, deadline: performance.now() + 60_000, solver: async () => highs,
        step() {}, checkpoint(p) { checkpoints.push(p); }, remember() {},
    });
    assert.equal(found.scores[recipe], 2);
    assert.equal(found.scores.wood, 1);
    assert.equal(found.plan.rate_per_second, 3);
    assert.deepEqual(found.stages, [['wood', 1], [recipe, 2], ['coins', 3]]);
    assert.deepEqual(floorRows.map(r => r.lower), [3600, 7200]);
    assert(checkpoints.length > 0);
});

test('a completed zero-output search is not described as a timeout in either language', () => {
    const message = recipeNoPlanMessage({ search_status: { termination: 'completed' } });
    assert.doesNotMatch(message, /제한 시간/);
    assert.match(message, /생산 불가로 확정하지 않았습니다/);
    const english = translateEnglish(message);
    assert.doesNotMatch(english, /[가-힣]|time limit/);
    assert.match(english, /did not confirm a plan/);
});

test('a true timeout keeps its distinct explanation', () => {
    assert.match(recipeNoPlanMessage({ search_status: { termination: 'time_limit' } }), /제한 시간/);
    assert.match(translateEnglish(recipeNoPlanMessage({ search_status: { termination: 'time_limit' } })), /time limit/);
});
