// A stand-in for @supabase/supabase-js, used ONLY by the admin browser tests. The real admin-access function runs unchanged on top of it; the data is a real PostgreSQL
// (the migrated test database). It implements the handful of query shapes admin-access uses, with every identifier checked, and nothing else.
const ID = /^[a-z_][a-z0-9_]*$/;
const ctx = () => globalThis.__CCU_TEST__;
const bad = (m) => { throw Object.assign(new Error(m), { code: 'FAKE' }); };

class Query {
  constructor(table) { if (!ID.test(table)) bad('table'); this.t = table; this.op = 'select'; this.cols = '*'; this.o = {}; this.f = []; this.ord = []; this.lim = null; this.one = false; this.ret = null; }
  select(c = '*', o = {}) { if (this.op === 'select') { this.cols = c; this.o = o; } else this.ret = c; return this; }
  insert(v) { this.op = 'insert'; this.vals = v; return this; }
  update(v) { this.op = 'update'; this.vals = v; return this; }
  eq(c, v) { this.f.push([c, '=', v]); return this; } gt(c, v) { this.f.push([c, '>', v]); return this; } gte(c, v) { this.f.push([c, '>=', v]); return this; } lte(c, v) { this.f.push([c, '<=', v]); return this; }
  ilike(c, v) { this.f.push([c, 'ilike', v]); return this; }
  in(c, vs) { this.f.push([c, 'in', vs]); return this; }
  or(s) { this.f.push([null, 'or', String(s).split(',').map((p) => { const m = p.match(/^([a-z_][a-z0-9_]*)\.eq\.(.*)$/); if (!m) bad('or'); return [m[1], m[2]]; })]); return this; }
  order(c, o = {}) { if (!ID.test(c)) bad('order'); this.ord.push(c + (o.ascending === false ? ' desc' : ' asc')); return this; }
  limit(n) { this.lim = Math.min(Number(n) || 0, 5000); return this; }
  maybeSingle() { this.one = true; return this; } single() { this.one = true; return this; }
  then(res, rej) { return this.run().then(res, rej); }
  async run() {
    try { return await this.exec(); } catch (e) { return { data: null, error: { code: String(e.code ?? 'ERR'), message: String(e.message).slice(0, 200) }, count: null }; }
  }
  where(params) {
    const parts = [];
    for (const [c, op, v] of this.f) {
      if (op === 'or') { parts.push('(' + v.map(([cc, vv]) => { if (!ID.test(cc)) bad('col'); params.push(vv); return `${cc} = $${params.length}`; }).join(' or ') + ')'); continue; }
      if (!ID.test(c)) bad('col');
      if (op === 'in') { params.push(v); parts.push(`${c} = any($${params.length})`); } else { params.push(v); parts.push(`${c} ${op} $${params.length}`); }
    }
    return parts.length ? ' where ' + parts.join(' and ') : '';
  }
  cols_(c) { return c === '*' ? '*' : c.split(',').map((x) => { x = x.trim(); if (!ID.test(x)) bad('col ' + x); return x; }).join(', '); }
  async exec() {
    const { pool } = ctx().db, t = `public.${this.t}`, params = [];
    if (this.op === 'select') {
      if (this.o.head) { const r = await pool.query(`select count(*)::int n from ${t}${this.where(params)}`, params); return { data: null, error: null, count: r.rows[0].n }; }
      let sql = `select ${this.cols_(this.cols)} from ${t}${this.where(params)}`; if (this.ord.length) sql += ' order by ' + this.ord.join(', '); if (this.lim != null) sql += ' limit ' + this.lim;
      const r = await pool.query(sql, params); return { data: this.one ? (r.rows[0] ?? null) : r.rows, error: null };
    }
    if (this.op === 'insert') {
      const rows = Array.isArray(this.vals) ? this.vals : [this.vals]; const keys = Object.keys(rows[0]); keys.forEach((k) => { if (!ID.test(k)) bad('col'); });
      const vals = rows.map((r) => '(' + keys.map((k) => { params.push(r[k] !== null && typeof r[k] === 'object' ? JSON.stringify(r[k]) : r[k]); return '$' + params.length; }).join(',') + ')').join(',');
      const r = await pool.query(`insert into ${t} (${keys.join(',')}) values ${vals}${this.ret ? ' returning ' + this.cols_(this.ret) : ''}`, params); return { data: this.ret ? (this.one ? r.rows[0] ?? null : r.rows) : null, error: null };
    }
    const keys = Object.keys(this.vals); keys.forEach((k) => { if (!ID.test(k)) bad('col'); });
    const set = keys.map((k) => { params.push(this.vals[k] !== null && typeof this.vals[k] === 'object' ? JSON.stringify(this.vals[k]) : this.vals[k]); return `${k} = $${params.length}`; }).join(', ');
    const w = this.where(params); const r = await pool.query(`update ${t} set ${set}${w}${this.ret ? ' returning ' + this.cols_(this.ret) : ''}`, params);
    return { data: this.ret ? (this.one ? r.rows[0] ?? null : r.rows) : null, error: null };
  }
}

export function createClient() {
  return {
    from: (t) => new Query(t),
    rpc: async (name, args = {}) => { try { return { data: await ctx().db.rpc(name, args), error: null }; } catch (e) { return { data: null, error: { code: String(e.code ?? 'ERR'), message: String(e.message).slice(0, 200) } }; } },
    auth: {
      getUser: async (token) => { const u = ctx().userByToken(token); return u ? { data: { user: u }, error: null } : { data: { user: null }, error: { message: 'invalid token' } }; },
      admin: { getUserById: async (id) => { const r = await ctx().db.q(`select id, email from auth.users where id = $1`, [id]); return { data: { user: r[0] ?? null }, error: null }; } },
    },
  };
}
