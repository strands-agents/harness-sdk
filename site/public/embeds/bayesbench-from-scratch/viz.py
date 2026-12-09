import os
import textwrap
from pathlib import Path

import graphviz
import matplotlib.pyplot as plt
import numpy as np
from IPython.display import SVG, display

THEMES = {
    "light": {
        "surface": "#ffffff", "ink": "#0b0b0b", "ink2": "#52514e", "muted": "#898781", "grid": "#e1e0d9",
        "axis": "#c3c2b7", "blue": "#2a78d6", "orange": "#e66a36", "green": "#159447", "red": "#d93a3a",
        "neutral": "#f0efec", "light_blue": "#cde2fb", "light_orange": "#fbe0d5", "light_green": "#d6f0df",
    },
    "dark": {
        "surface": "#000000", "ink": "#ffffff", "ink2": "#c9c9c9", "muted": "#999696", "grid": "#2c2c2c",
        "axis": "#666464", "blue": "#5aa2f2", "orange": "#f0834f", "green": "#35c46c", "red": "#f06b6b",
        "neutral": "#1c1c1c", "light_blue": "#12305a", "light_orange": "#5a2a14", "light_green": "#123d22",
    },
}
THEME = os.environ.get("BB_THEME", "light")
C = THEMES[THEME]
FIG_DIR = os.environ.get("BB_FIG_DIR")


def setup_style() -> None:
    plt.rcParams.update({
        "figure.facecolor": C["surface"], "axes.facecolor": C["surface"], "savefig.facecolor": C["surface"],
        "axes.edgecolor": C["axis"], "axes.labelcolor": C["ink2"], "axes.titlecolor": C["ink"],
        "axes.titlesize": 11, "axes.titleweight": "bold", "axes.titlelocation": "left", "axes.grid": False,
        "axes.spines.top": False, "axes.spines.right": False, "grid.color": C["grid"], "grid.linewidth": 0.6,
        "xtick.color": C["muted"], "ytick.color": C["muted"], "text.color": C["ink2"], "font.size": 10,
        "legend.frameon": False, "legend.fontsize": 8.5, "figure.dpi": 110,
    })


def _done(fig, name: str) -> None:
    if FIG_DIR:
        out = Path(FIG_DIR)
        out.mkdir(parents=True, exist_ok=True)
        fig.savefig(out / f"{name}.png", dpi=200, transparent=True, bbox_inches="tight")
    plt.show()


def loop_diagram():
    dot = graphviz.Digraph(graph_attr={"rankdir": "TB", "bgcolor": "transparent", "nodesep": "0.35", "ranksep": "0.4"})
    dot.attr("node", shape="box", style="rounded,filled", fontname="Helvetica", fontsize="11",
             fillcolor=C["neutral"], color=C["axis"], fontcolor=C["ink"], margin="0.18,0.09")
    dot.attr("edge", color=C["muted"], fontname="Helvetica", fontsize="9", fontcolor=C["ink2"])
    dot.node("propose", "propose candidates\\nrewriter for text, Bayesian optimizer for settings")
    dot.node("run", "run each candidate on the training tasks\\nevery run is one noisy pass or fail")
    dot.node("fit", "fit the score model to every result so far\\nBayesBenchModel: what we build here", fillcolor=C["light_orange"],
             color=C["orange"], penwidth="2")
    dot.node("rank", "rank candidates by the model's estimates\\nnot by raw averages", fillcolor=C["light_blue"],
             color=C["blue"])
    dot.node("final", "finalists and baseline rerun on validation tasks\\npick the best that is 90% sure to meet every constraint")
    dot.node("test", "pick vs. baseline on test tasks\\ndifference with a 90% interval")
    dot.edge("propose", "run")
    dot.edge("run", "fit")
    dot.edge("fit", "rank")
    dot.edge("rank", "propose", label="  next search step", constraint="false")
    dot.edge("rank", "final", label="  search budget spent")
    dot.edge("final", "test")
    svg = dot.pipe(format="svg").decode()
    if FIG_DIR:
        out = Path(FIG_DIR)
        out.mkdir(parents=True, exist_ok=True)
        (out / "loop.svg").write_text(svg)
    display(SVG(svg))


def plot_truth(ids, truth, cands):
    order = sorted(ids, key=truth.get)
    fig, ax = plt.subplots(figsize=(9, 3.2))
    colors = {"low": C["muted"], "medium": C["blue"], "high": C["orange"]}
    for effort, color in colors.items():
        xs = [i for i, c in enumerate(order) if cands[c]["effort"] == effort]
        ax.vlines(xs, 0.3, [truth[order[i]] for i in xs], color=C["grid"], linewidth=1.5)
        ax.scatter(xs, [truth[order[i]] for i in xs], color=color, s=58, zorder=3, label=f"effort = {effort}")
    ax.set_xticks(range(len(order)), order, rotation=60, fontsize=8)
    ax.get_xticklabels()[order.index("baseline")].set_color(C["ink"])
    ax.set_ylim(0.3, 0.72)
    ax.set_ylabel("true pass rate")
    ax.legend(loc="upper left", ncol=3)
    ax.set_title("The truth we invented (the optimizer never sees this)")
    _done(fig, "truth")


def plot_lucky(ids, truth, raw, winner, best):
    fig, ax = plt.subplots(figsize=(6.4, 5.4))
    lo, hi = 0.25, 0.85
    ax.plot([lo, hi], [lo, hi], color=C["axis"], linewidth=1, linestyle="--")
    ax.text(0.325, 0.345, "raw score = truth", color=C["muted"], fontsize=8, ha="center", va="bottom", rotation=42)
    others = [c for c in ids if c not in (winner, best, "baseline")]
    ax.scatter([truth[c] for c in others], [raw[c] for c in others], s=42, color=C["blue"], alpha=0.75, linewidth=0)
    ax.scatter([truth["baseline"]], [raw["baseline"]], s=70, color=C["muted"], zorder=3)
    ax.scatter([truth[best]], [raw[best]], s=70, color=C["green"], zorder=3)
    ax.scatter([truth[winner]], [raw[winner]], s=90, color=C["orange"], zorder=3)
    ax.annotate("", xy=(truth[winner], truth[winner] + 0.008), xytext=(truth[winner], raw[winner] - 0.014),
                arrowprops={"arrowstyle": "->", "color": C["orange"], "linewidth": 1.5})
    ax.text(truth[winner] - 0.012, raw[winner] + 0.014,
            f"{winner} tops the leaderboard at {raw[winner]:.2f},\nits true pass rate is {truth[winner]:.2f}",
            color=C["orange"], fontsize=9, ha="center", va="bottom")
    ax.text(truth[best] + 0.014, raw[best] - 0.004, f"{best}, the true best ({truth[best]:.2f}),\nscored {raw[best]:.2f}",
            color=C["green"], fontsize=9, va="top")
    ax.text(truth["baseline"] + 0.014, raw["baseline"],
            f"baseline scored {raw['baseline']:.2f},\nits true pass rate is {truth['baseline']:.2f}", color=C["muted"],
            fontsize=9, va="center")
    ax.set_xlim(lo, hi)
    ax.set_ylim(lo, hi + 0.03)
    ax.set_xlabel("true pass rate")
    ax.set_ylabel("raw score: tasks passed out of 20")
    ax.set_title("The leaderboard winner is the luckiest, not the best")
    _done(fig, "lucky")


def plot_update(m0, s0, y, sy, m1, s1):
    x = np.linspace(0.2, 1.0, 600)
    pdf = lambda m, s: np.exp(-0.5 * ((x - m) / s) ** 2) / (s * np.sqrt(2 * np.pi))
    fig, ax = plt.subplots(figsize=(9, 3.3))
    ax.plot(x, pdf(m0, s0), color=C["muted"], linewidth=2, label=f"before (prior): {m0:.3f} ± {s0:.3f}")
    ax.plot(x, pdf(y, sy), color=C["blue"], linewidth=1.6, linestyle="--", label=f"what 20 tasks say: {y:.3f} ± {sy:.3f}")
    ax.plot(x, pdf(m1, s1), color=C["orange"], linewidth=2.6, label=f"after (posterior): {m1:.3f} ± {s1:.3f}")
    ax.set_xlabel("pass rate of this candidate")
    ax.set_yticks([])
    ax.legend(loc="upper left")
    ax.set_title("A belief update is two Gaussians multiplied: the narrower one wins")
    _done(fig, "update")


def plot_weight_vs_tasks(ns, weights, marked):
    fig, ax = plt.subplots(figsize=(9, 3.1))
    ax.plot(ns, weights, color=C["blue"], linewidth=2)
    for n, w in marked:
        ax.scatter([n], [w], color=C["orange"], zorder=3, s=45)
        ax.text(n, w + 0.045, f"{n} tasks\n{w:.0%}", ha="center", fontsize=8.5, color=C["orange"])
    ax.set_xscale("log")
    ax.set_xticks([2, 5, 20, 80, 320, 2000], ["2", "5", "20", "80", "320", "2000"])
    ax.minorticks_off()
    ax.set_ylim(0, 1.12)
    ax.set_xlabel("tasks behind the score (log scale)")
    ax.set_ylabel("weight on the measured score")
    ax.set_title("Few tasks: trust the prior. Many tasks: trust the score.")
    _done(fig, "weight")


def plot_design(X, row_labels, groups):
    from matplotlib.colors import ListedColormap

    coded = np.zeros(X.shape)
    for index, (_, start, stop, _) in enumerate(groups, 1):
        coded[:, start:stop] = X[:, start:stop] * index
    cmap = ListedColormap([C["neutral"], *(C[color] for *_, color in groups)])
    fig, ax = plt.subplots(figsize=(10.5, 3.3))
    ax.pcolormesh(coded, cmap=cmap, vmin=0, vmax=len(groups), edgecolors=C["surface"], linewidth=1.2)
    ax.invert_yaxis()
    ax.set_yticks(np.arange(len(row_labels)) + 0.5, row_labels, fontsize=8)
    ax.set_xticks([])
    ax.tick_params(length=0)
    for label, start, stop, color in groups:
        ax.plot([start + 0.1, stop - 0.1], [-0.25, -0.25], color=C[color], linewidth=3, clip_on=False, solid_capstyle="butt")
        ax.text((start + stop) / 2, -0.45, label, ha="center", va="bottom", fontsize=8.5, color=C[color])
    ax.set_title("One row per (candidate, task): which effects are switched on", pad=34)
    for spine in ax.spines.values():
        spine.set_visible(False)
    _done(fig, "design")


def plot_shrinkage(ids, truth, raw, est, sd, winner, pick, name="shrinkage", title="The model pulls every score toward what its settings predict"):
    order = sorted(ids, key=lambda c: raw[c])
    fig, ax = plt.subplots(figsize=(9.5, 4.6))
    xs = np.arange(len(order))
    for x, c in zip(xs, order):
        ax.annotate("", xy=(x, est[c]), xytext=(x, raw[c]),
                    arrowprops={"arrowstyle": "-", "color": C["axis"], "linewidth": 1.6})
    ax.scatter(xs, [raw[c] for c in order], s=42, color=C["blue"], label="raw score", zorder=3)
    ax.errorbar(xs, [est[c] for c in order], yerr=[1.645 * sd[c] for c in order], fmt="o", color=C["orange"],
                markersize=6, elinewidth=1, capsize=0, label="model estimate, 90% interval", zorder=4)
    ax.scatter(xs, [truth[c] for c in order], s=70, marker="_", color=C["ink"], linewidth=2, label="truth", zorder=5)
    ax.set_xticks(xs, order, rotation=60, fontsize=8)
    for c, color in ((winner, C["blue"]), (pick, C["orange"])):
        ax.get_xticklabels()[order.index(c)].set_color(color)
        ax.get_xticklabels()[order.index(c)].set_fontweight("bold")
    ax.set_ylabel("pass rate")
    ax.set_ylim(0.2, 0.92)
    ax.legend(loc="upper left", ncol=3)
    ax.set_title(title)
    _done(fig, name)


def plot_tau(taus, rmse_small, rmse_big, logev_small, logev_big, true_tau):
    fig, (a, b) = plt.subplots(1, 2, figsize=(10.5, 3.6))
    series = ((rmse_small, logev_small, C["blue"], "1 run per task"), (rmse_big, logev_big, C["green"], "20 runs per task"))
    for rmse, logev, color, label in series:
        a.plot(taus, rmse, color=color, linewidth=2.2, marker="o", markersize=4, label=label)
        b.plot(taus, np.asarray(logev) - np.max(logev), color=color, linewidth=2.2, marker="o", markersize=4, label=label)
    for ax in (a, b):
        ax.axvline(true_tau, color=C["muted"], linestyle=":", linewidth=1.2)
        ax.set_xscale("log")
        ax.set_xticks([0.0025, 0.01, 0.04, 0.15], ["0.0025", "0.01", "0.04", "0.15"])
        ax.minorticks_off()
        ax.set_xlabel("leash: prior sd of a candidate's own effect")
    a.text(true_tau * 1.1, a.get_ylim()[1], "true spread\nof rewrites", color=C["muted"], fontsize=8, va="top")
    a.set_ylim(0, None)
    a.set_ylabel("error against the truth (RMSE)")
    a.set_title("What we want: the leash with least error")
    a.legend(loc="center left")
    b.set_ylim(-30, 1.5)
    b.set_ylabel("log evidence, relative to its best")
    b.set_title("What we can compute: the evidence")
    fig.tight_layout()
    _done(fig, "tau")


def plot_effects(rows):
    fig, ax = plt.subplots(figsize=(9, 2.9))
    ys = np.arange(len(rows))[::-1]
    for yy, (label, mean, lo, hi, true) in zip(ys, rows):
        ax.plot([lo, hi], [yy, yy], color=C["orange"], linewidth=3, solid_capstyle="round")
        ax.scatter([mean], [yy], color=C["orange"], s=55, zorder=3)
        ax.scatter([true], [yy], marker="|", s=260, color=C["ink"], linewidth=2, zorder=4)
    ax.axvline(0, color=C["axis"], linewidth=1)
    ax.set_yticks(ys, [r[0] for r in rows])
    ax.set_ylim(-0.6, len(rows) - 0.4)
    ax.set_xlabel("change in pass rate (dot and bar: estimate with 90% interval, tick mark: truth)")
    ax.set_title("Asking the posterior: how much is each change worth?")
    _done(fig, "effects")


def plot_z(z_good, z_bad, window, bias_limit):
    fig, axes = plt.subplots(1, 2, figsize=(10.5, 3.2), sharey=True)
    for ax, z, title, color in ((axes[0], z_good, "Honest noise: z-scores look like N(0, 1)", C["blue"]),
                                (axes[1], z_bad, "Noise understated 4x: the check flags", C["red"])):
        ax.axhspan(-2, 2, color=C["neutral"])
        ax.axhline(0, color=C["axis"], linewidth=1)
        ax.scatter(range(1, len(z) + 1), z, s=22, color=color, zorder=3)
        for edge in range(window, len(z), window):
            ax.axvline(edge + 0.5, color=C["axis"], linewidth=0.8, linestyle=":")
        ax.set_xlabel(f"held-out candidate (windows of {window})")
        ax.set_title(title)
    axes[0].set_ylabel("z = (score − predicted) / sd")
    fig.tight_layout()
    _done(fig, "zscores")


def plot_scoreboard(rows):
    fig, axes = plt.subplots(1, len(rows), figsize=(10.5, 3.2))
    for ax, (title, raw, model, fmt, better) in zip(axes, rows):
        bars = ax.bar(["raw\nscores", "BayesBench\nModel"], [raw, model], color=[C["blue"], C["orange"]], width=0.6)
        for bar, value in zip(bars, (raw, model)):
            ax.text(bar.get_x() + bar.get_width() / 2, bar.get_height(), fmt.format(value), ha="center", va="bottom",
                    fontsize=10, color=C["ink"])
        ax.set_title(textwrap.fill(title, 22), fontsize=9.5)
        ax.set_yticks([])
        ax.set_ylim(0, max(raw, model) * 1.2)
        ax.spines["left"].set_visible(False)
        ax.set_xlabel(better, fontsize=8.5, color=C["muted"])
    fig.tight_layout()
    _done(fig, "scoreboard")
