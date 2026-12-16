/**
 * Option pricing with radial basis functions — after A. Pena, "Option Pricing with Radial Basis Functions: A Tutorial"
 * (Wilmott). Kansa unsymmetric collocation of the dividend-free Black-Scholes PDE in log price x = ln S:
 *   U_t + ½σ² U_xx + (r − ½σ²) U_x − r U = 0 on [ln a, ln b],   U(x, T) = g(eˣ).
 *  1. N equidistant nodes ξ_j in x, M time steps of dt = T / M marching back from maturity.
 *  2. Hardy multiquadric φ(r) = √(r² + c²) with c = 4 · node spacing (the paper's tables are reproduced with this).
 *  3. U(x, t) = Σ λ_j(t) φ(|x − ξ_j|);  λ' = P λ,  P = r I − ½σ² Φ⁻¹Φ_xx − (r − ½σ²) Φ⁻¹Φ_x.
 *  4. θ-method (θ = ½, Crank–Nicolson): (I + dt(1−θ)P) λᵏ = (I − dt θ P) λᵏ⁻¹.
 *  5. Boundary update each step: U = Φλ, set U₁ = α(t), U_N = β(t), λ = Φ⁻¹U.
 *  6. American put: project U := max(U, payoff) each step (early exercise).
 *  Contracts: European call, American put, continuous up-and-out call with the barrier at the upper edge b.
 * Δ and Γ convert from x-derivatives: Δ = U_x / S, Γ = (U_xx − U_x) / S².
 */

export type RbfContract = 'euro_call' | 'euro_put' | 'american_put' | 'up_out_call';

export interface RbfIn {
  contract: RbfContract;
  E: number;
  T: number;
  sigma: number;
  r: number;
  /** Domain [a, b] in S (b = the barrier for the up-and-out call). */
  a: number;
  b: number;
  N: number;
  M: number;
  theta?: number;
  /** Shape parameter as a multiple of the node spacing (default 4). */
  cMult?: number;
}

export interface RbfOut {
  nodesS: number[];
  /** λ coefficients at t = 0. */
  lambda: number[];
  /** V at the nodes for every time level k = 0 (maturity) … M (today): surface[k][j]. */
  surface: number[][];
  value: (S: number) => number;
  delta: (S: number) => number;
  gamma: (S: number) => number;
}

type Mat = number[][];

function luDecompose(A: Mat): { lu: Mat; piv: number[] } {
  const n = A.length;
  const lu = A.map((r) => r.slice());
  const piv = Array.from({ length: n }, (_, i) => i);
  for (let k = 0; k < n; k++) {
    let p = k;
    for (let i = k + 1; i < n; i++) if (Math.abs(lu[i][k]) > Math.abs(lu[p][k])) p = i;
    if (p !== k) {
      [lu[p], lu[k]] = [lu[k], lu[p]];
      [piv[p], piv[k]] = [piv[k], piv[p]];
    }
    const d = lu[k][k] || 1e-300;
    for (let i = k + 1; i < n; i++) {
      const f = (lu[i][k] /= d);
      if (f) for (let j = k + 1; j < n; j++) lu[i][j] -= f * lu[k][j];
    }
  }
  return { lu, piv };
}

function luSolve({ lu, piv }: { lu: Mat; piv: number[] }, b: readonly number[]): number[] {
  const n = lu.length;
  const y = piv.map((p) => b[p]);
  for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) y[i] -= lu[i][j] * y[j];
  for (let i = n - 1; i >= 0; i--) {
    for (let j = i + 1; j < n; j++) y[i] -= lu[i][j] * y[j];
    y[i] /= lu[i][i];
  }
  return y;
}

const matVec = (A: Mat, x: readonly number[]) => A.map((r) => r.reduce((s, v, j) => s + v * x[j], 0));

export function rbfPrice(o: RbfIn): RbfOut {
  const { E, T, sigma, r, N, M } = o;
  const theta = o.theta ?? 0.5;
  const xa = Math.log(o.a);
  const xb = Math.log(o.b);
  const dx = (xb - xa) / (N - 1);
  const c = (o.cMult ?? 4) * dx;
  const c2 = c * c;
  const xi = Array.from({ length: N }, (_, j) => xa + j * dx);
  const phi = (d: number) => Math.sqrt(d * d + c2);
  const phiX = (d: number) => d / Math.sqrt(d * d + c2);
  const phiXX = (d: number) => c2 / (d * d + c2) ** 1.5;
  const Phi = xi.map((x) => xi.map((z) => phi(x - z)));
  const PhiX = xi.map((x) => xi.map((z) => phiX(x - z)));
  const PhiXX = xi.map((x) => xi.map((z) => phiXX(x - z)));
  const luPhi = luDecompose(Phi);
  // Φ⁻¹A column by column.
  const solveCols = (A: Mat): Mat => {
    const cols = A[0].map((_, j) => luSolve(luPhi, A.map((row) => row[j])));
    return A.map((_, i) => cols.map((col) => col[i]));
  };
  const iXX = solveCols(PhiXX);
  const iX = solveCols(PhiX);
  const s2 = sigma * sigma;
  const P: Mat = xi.map((_, i) => xi.map((__, j) => (i === j ? r : 0) - 0.5 * s2 * iXX[i][j] - (r - 0.5 * s2) * iX[i][j]));
  const dt = T / M;
  const H = P.map((row, i) => row.map((v, j) => (i === j ? 1 : 0) + dt * (1 - theta) * v));
  const G = P.map((row, i) => row.map((v, j) => (i === j ? 1 : 0) - dt * theta * v));
  const luH = luDecompose(H);
  const S = xi.map(Math.exp);
  const call = o.contract === 'euro_call' || o.contract === 'up_out_call';
  const g = S.map((s) => Math.max(0, call ? s - E : E - s));
  const bounds = (tau: number): [number, number] => {
    switch (o.contract) {
      case 'euro_call':
        return [0, o.b - E * Math.exp(-r * tau)];
      case 'euro_put':
        return [E * Math.exp(-r * tau) - o.a, 0];
      case 'american_put':
        return [E * Math.exp(-r * tau), 0];
      default:
        return [0, 0];
    }
  };
  let lam = luSolve(luPhi, g);
  const surface: number[][] = [g.slice()];
  for (let k = 1; k <= M; k++) {
    lam = luSolve(luH, matVec(G, lam));
    const U = matVec(Phi, lam);
    const [al, be] = bounds(k * dt);
    U[0] = al;
    U[N - 1] = be;
    if (o.contract === 'american_put') for (let j = 0; j < N; j++) U[j] = Math.max(U[j], g[j]);
    lam = luSolve(luPhi, U);
    surface.push(U);
  }
  const sum = (f: (d: number) => number, x: number) => lam.reduce((s, l, j) => s + l * f(x - xi[j]), 0);
  return {
    nodesS: S,
    lambda: lam,
    surface,
    value: (s) => sum(phi, Math.log(s)),
    delta: (s) => sum(phiX, Math.log(s)) / s,
    gamma: (s) => (sum(phiXX, Math.log(s)) - sum(phiX, Math.log(s))) / (s * s),
  };
}

/** Closed-form continuous up-and-out call (Merton / Reiner-Rubinstein, q = 0, rebate 0), for checking the RBF value. */
export function upOutCallExact(S: number, E: number, B: number, T: number, sigma: number, r: number): number {
  if (S >= B) return 0;
  const N = (x: number) => 0.5 * (1 + erfLocal(x / Math.SQRT2));
  const sT = sigma * Math.sqrt(T);
  const lam = (r + 0.5 * sigma * sigma) / (sigma * sigma);
  const x1 = Math.log(S / B) / sT + lam * sT;
  const y1 = Math.log(B / S) / sT + lam * sT;
  const y = Math.log((B * B) / (S * E)) / sT + lam * sT;
  const d1 = Math.log(S / E) / sT + lam * sT;
  const df = Math.exp(-r * T);
  const p = (B / S) ** (2 * lam);
  const p2 = (B / S) ** (2 * lam - 2);
  const c = S * N(d1) - E * df * N(d1 - sT);
  const cdi = S * N(x1) - E * df * N(x1 - sT) - S * p * (N(-y) - N(-y1)) + E * df * p2 * (N(-y + sT) - N(-y1 + sT));
  return c - cdi;
}

function erfLocal(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
}
