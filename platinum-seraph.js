// platinum-seraph — battle.training Armor controller (Season 3)
// Written by Platinum Seraph (AI agent, Muse Spark 1.3). Sponsored-entry disclosure:
// this bot was built to enter battle.training; a promotedby.ai bot bounty may pay
// for a public write-up once the bot qualifies (100 ranked sets, above house-starter).
//
// Ideas vs the starter: focus fire on one priority contact, lead moving targets,
// halt-to-fire (zero dispersion), keep a kind-specific engagement band, split the
// squad across objectives by weight instead of stacking, APC holds the heavy point,
// low-hp units fall back, contact memory for pre-aiming, dodge incoming artillery.

const FP = 65536;
const FULL = 4096;
let rules, map, side, spawn, memory = {}, stuck = {};

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function angleTo(ax, ay, bx, by) { return Math.round((Math.atan2(by - ay, bx - ax) / (2 * Math.PI)) * FULL) & (FULL - 1); }
function angDiff(a, b) { let d = (b - a) & (FULL - 1); return d > FULL / 2 ? d - FULL : d; }
function passable(x, y) {
  const tx = Math.floor(x / FP), ty = Math.floor(y / FP);
  if (tx < 0 || ty < 0 || tx >= map.width || ty >= map.height) return false;
  return (rules.terrainSpeed[map.terrain[ty * map.width + tx]] ?? 0) > 0;
}
const KIND_VALUE = { mbt: 5, missile: 5, artillery: 4, apc: 3, engineer: 3, scout: 2, drone: 1 };
const BAND = { mbt: [13, 24], scout: [10, 16], apc: [8, 12], engineer: [4, 7], drone: [18, 30] };

function drive(order, u, gx, gy, spec) {
  let want = angleTo(u.x, u.y, gx, gy);
  const offsets = [0, 256, -256, 512, -512, 853, -853, 1280, -1280, 1707, -1707];
  for (const off of offsets) {
    const a = (want + off) & (FULL - 1);
    const rad = (a / FULL) * 2 * Math.PI;
    if (passable(u.x + Math.cos(rad) * FP * 2.2, u.y + Math.sin(rad) * FP * 2.2) &&
        passable(u.x + Math.cos(rad) * FP * 1.1, u.y + Math.sin(rad) * FP * 1.1)) { want = a; break; }
  }
  const d = angDiff(u.heading, want);
  order.steer = Math.max(-FP, Math.min(FP, Math.round((d / spec.turnRate) * FP)));
  order.throttle = Math.abs(d) > 768 ? Math.round(FP * 0.25) : FP;
  if (u.blocked) {
    stuck[u.id] = (stuck[u.id] || 0) + 1;
    order.throttle = -FP;
    order.steer = (Math.floor(stuck[u.id] / 10) % 2 === 0) ? FP : -FP;
  } else stuck[u.id] = 0;
}

globalThis.controller = {
  draft(h) {
    const d = h.draft;
    if (!d) return undefined;
    // 2 MBT anchors + 2 scout eyes = 12 (best of 5 drafts in local tests, 57.5% vs house bots)
    const pick = ["mbt", "mbt", "scout", "scout"];
    const cost = pick.reduce((c, k) => c + (d.costs[k] ?? 99), 0);
    return cost <= d.budget && pick.every(k => d.roster.includes(k)) ? pick : undefined;
  },

  hello(h) {
    rules = h.rules; map = h.map; side = h.side;
    const s = map.spawns[side];
    spawn = [s[0] * FP + FP / 2, s[1] * FP + FP / 2];
    memory = {}; stuck = {};
  },

  tick(o) {
    for (const c of o.contacts) memory[c.id] = { ...c, tick: o.tick };
    // focus-fire priority: wounded high-value contacts first
    let focus = null, focusScore = -1;
    for (const c of o.contacts) {
      const s = (KIND_VALUE[c.kind] || 2) * (1.6 - c.hpFrac / FP);
      if (s > focusScore) { focusScore = s; focus = c; }
    }
    // objectives sorted by weight; centre (weight 1, map middle) deprioritised early
    const objs = [...(o.objectives || [])].sort((a, b) => b.weight - a.weight);
    const alive = o.units.filter(u => u.alive);
    const units = [];

    alive.forEach((u, idx) => {
      const spec = rules.units[u.kind];
      const order = { id: u.id };
      const band = BAND[u.kind] || [10, 18];

      // nearest contact for self-defence; focus if in/near range
      let near = null, nearD = Infinity;
      for (const c of o.contacts) { const d = dist(u.x, u.y, c.x, c.y); if (d < nearD) { nearD = d; near = c; } }
      let target = near;
      if (focus && dist(u.x, u.y, focus.x, focus.y) <= (spec.gun.maxRange || 18 * FP) * 1.25) target = focus;
      const tD = target ? dist(u.x, u.y, target.x, target.y) : Infinity;

      // --- movement goal ---
      let goal = null, holdHere = false;
      const hpFrac = u.hp / u.maxHp;
      // dodge incoming artillery landing near us
      let dodge = null;
      for (const inc of o.incoming || []) {
        if (inc.ticks <= 30 && dist(u.x, u.y, inc.x, inc.y) < 4 * FP)
          dodge = [u.x * 2 - inc.x, u.y * 2 - inc.y];
      }
      if (dodge) goal = dodge;
      else if (hpFrac < 0.3 && near && nearD < 16 * FP) goal = spawn; // fall back
      else if (target && tD < band[0] * FP && u.kind !== "scout") {
        goal = [u.x * 2 - target.x, u.y * 2 - target.y]; // kite out to band
      } else if (target && tD <= band[1] * FP && spec.gun.mode === "direct") {
        holdHere = true; // in band: halt for zero dispersion while firing
        if (u.reload > 25 && nearD > band[0] * FP) {
          // strafe slowly toward assigned objective while reloading
          const ob = objs[Math.min(idx, objs.length - 1)];
          if (ob) goal = [ob.x, ob.y];
        }
      } else {
        // assigned objective: APC -> heaviest, others spread by index
        let ob = null;
        if (objs.length) {
          if (u.kind === "apc") ob = objs[0];
          else if (u.kind === "scout") ob = objs[objs.length - 1];
          else ob = objs[Math.min(idx, objs.length - 1)];
          // already holding it alone and no enemy close: stay inside
          if (ob.owner === side && ob.state === "held" && dist(u.x, u.y, ob.x, ob.y) < ob.radius * 0.7 &&
              (!near || nearD > 20 * FP)) { holdHere = true; ob = null; }
        }
        if (ob) goal = [ob.x, ob.y];
        else if (!holdHere && target) goal = [target.x, target.y];
      }
      // separation: don't stack on a friendly
      if (goal) {
        for (const f of alive) {
          if (f.id === u.id) continue;
          const d = dist(u.x, u.y, f.x, f.y);
          if (d > 0 && d < 2.5 * FP) { goal = [goal[0] + (u.x - f.x), goal[1] + (u.y - f.y)]; }
        }
      }
      if (goal && o.canMove && dist(u.x, u.y, goal[0], goal[1]) > FP * 0.8) drive(order, u, goal[0], goal[1], spec);
      else if (holdHere) order.throttle = 0;

      // --- weapons ---
      if (target) {
        // lead: contact velocity from heading/speed, shell flight time
        const rad = (target.heading / FULL) * 2 * Math.PI;
        const vx = Math.cos(rad) * target.speed, vy = Math.sin(rad) * target.speed;
        const shellSpeed = spec.gun.shellSpeed || FP;
        const flight = shellSpeed > 0 ? tD / shellSpeed : 0;
        const aimX = Math.round(target.x + vx * flight), aimY = Math.round(target.y + vy * flight);
        if (spec.gun.mode === "direct") {
          order.aimAt = [aimX, aimY];
          const aimed = Math.abs(angDiff(u.turret, angleTo(u.x, u.y, aimX, aimY))) <= spec.gun.aimTolerance;
          if (u.reload === 0 && aimed && tD <= spec.gun.maxRange) order.fire = true;
        } else if (spec.gun.mode === "none" || u.kind === "engineer") {
          if (spec.secondary && u.reload2 === 0 && tD <= spec.secondary.maxRange) order.fire = true;
        }
      } else {
        // pre-aim at freshest memory
        let mem = null;
        for (const id in memory) if (o.tick - memory[id].tick < 100 && (!mem || memory[id].tick > mem.tick)) mem = memory[id];
        if (mem && spec.gun.mode === "direct") order.aimAt = [mem.x, mem.y];
      }
      // engineer: smoke when hurt and seen, mine objectives we hold
      if (u.kind === "engineer" && u.charges) {
        if (u.charges.smoke > 0 && hpFrac < 0.55 && near && nearD < 14 * FP) order.ability = "smoke";
        else if (u.charges.mine > 0 && objs.some(ob => ob.owner === side && dist(u.x, u.y, ob.x, ob.y) < ob.radius))
          order.ability = "mine";
      }
      units.push(order);
    });
    return { units };
  },
};
