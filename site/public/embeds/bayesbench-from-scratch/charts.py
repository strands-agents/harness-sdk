import itertools

import graphviz
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.patches import Rectangle
from matplotlib.ticker import MultipleLocator

BLUE, ORANGE, GREEN, GRAY = "#2a78d6", "#e66a36", "#159447", "#898781"
PALE, SILVER = "#f0efec", "#d5d4cc"
ROLL_COLORS = ("#7b3fb5", "#159447", "#2a78d6")
plt.rcParams.update({"figure.dpi": 110, "font.size": 10, "legend.frameon": False})
plt.rcParams.update({"axes.spines.top": False, "axes.spines.right": False})
plt.rcParams.update({"axes.titleweight": "bold", "axes.titlelocation": "left"})

ROWS = list(itertools.product(["off", "on"], ["off", "on"]))
COLS = list(itertools.product(["low", "medium", "high"], ["auto", "agentic"]))


def flow():
    chart = graphviz.Digraph(
        graph_attr={"rankdir": "TB", "nodesep": "0.3", "ranksep": "0.3"},
        node_attr={
            "shape": "box",
            "style": "rounded,filled",
            "fontname": "Helvetica",
            "fontsize": "11",
        },
        edge_attr={"fontname": "Helvetica", "fontsize": "9", "color": GRAY},
    )
    plain = {"fillcolor": PALE, "color": "#c3c2b7"}
    chart.node("start", "score the baseline on the training tasks", **plain)
    chart.node(
        "selection", "SELECTION\npick the candidate to build on", fillcolor="#dbe9fa", color=BLUE
    )
    chart.node("search", "SEARCH\npropose a few new candidates", fillcolor="#d9f0e1", color=GREEN)
    chart.node(
        "run", "run each one on the training tasks\n(every run is a noisy pass or fail)", **plain
    )
    chart.node(
        "fit",
        "SCORE MODEL\nfit BayesBench to every result so far,\nand rank the candidates by its estimates",
        fillcolor="#fbe0d5",
        color=ORANGE,
    )
    chart.node(
        "end",
        "rerun the top few on validation tasks,\npick one, and test it against the baseline",
        **plain,
    )
    chart.edges(
        [("start", "selection"), ("selection", "search"), ("search", "run"), ("run", "fit")]
    )
    chart.edge("fit", "selection", label="  next step", constraint="false")
    chart.edge("fit", "end", label="  budget spent")
    return chart


def _grid(ax, values, title, cmap="Blues", lo=0.3, hi=0.85, fmt="{:.2f}"):
    grid = np.array([[values.get((e, c, p, m), np.nan) for e, c in COLS] for p, m in ROWS])
    ax.imshow(grid, cmap=cmap, vmin=lo, vmax=hi)
    for (r, c), value in np.ndenumerate(grid):
        if not np.isnan(value):
            ink = "white" if value > (lo + hi) / 2 else "black"
            ax.text(c, r, fmt.format(value), ha="center", va="center", fontsize=9, color=ink)
    ax.set_xticks(range(len(COLS)), [f"{e}\n{c}" for e, c in COLS], fontsize=8)
    ax.set_yticks(range(len(ROWS)), [f"planner {p}\nmemory {m}" for p, m in ROWS], fontsize=8)
    ax.set_title(title)


def grids(titled_values):
    fig, axes = plt.subplots(1, len(titled_values), figsize=(11, 3.1))
    for ax, (title, values) in zip(axes, titled_values.items()):
        _grid(ax, values, title)
    plt.tight_layout()
    plt.show()


def score_histograms(one_agent, winners, true_rate):
    fig, (left, right) = plt.subplots(1, 2, figsize=(11, 2.8), sharex=True)
    left.hist(one_agent, bins=np.arange(0.025, 1.0, 0.05), color=BLUE, rwidth=0.9)
    left.set_title("One agent, scored 10,000 times")
    right.hist(winners, bins=np.arange(0.025, 1.0, 0.05), color=ORANGE, rwidth=0.9)
    right.set_title("The winner among 19 identical agents")
    for ax in (left, right):
        ax.axvline(true_rate, color="black", linewidth=1.5)
        ax.set_xlabel("score: fraction of 20 tasks passed (black line: the true pass rate)")
        ax.set_yticks([])
    plt.tight_layout()
    plt.show()


def belief_update(prior, score, posterior, truth, label):
    x = np.linspace(0.3, 1.0, 500)

    def bell(mean, sd):
        return np.exp(-0.5 * ((x - mean) / sd) ** 2) / (sd * np.sqrt(2 * np.pi))

    plt.figure(figsize=(8, 2.8))
    plt.plot(
        x,
        bell(*prior),
        color=GRAY,
        linewidth=2,
        label=f"before (prior): {prior[0]:.3f} ± {prior[1]:.3f}",
    )
    plt.plot(
        x,
        bell(*score),
        color=BLUE,
        linestyle="--",
        label=f"what 20 tasks say: {score[0]:.3f} ± {score[1]:.3f}",
    )
    plt.plot(
        x,
        bell(*posterior),
        color=ORANGE,
        linewidth=2.5,
        label=f"after (posterior): {posterior[0]:.3f} ± {posterior[1]:.3f}",
    )
    plt.axvline(truth, color="black", linewidth=1)
    plt.yticks([])
    plt.xlabel(f"pass rate of {label} (black line: the truth)")
    plt.legend(loc="upper right", fontsize=8.5)
    plt.title("A belief update is two bell curves multiplied: the narrower one wins")
    plt.show()


def clouds(beliefs, titles, truth):
    fig, axes = plt.subplots(1, 3, figsize=(11, 3.5), sharex=True, sharey=True)
    for ax, (mean, cov), title in zip(axes, beliefs, titles):
        cloud = np.random.default_rng(0).multivariate_normal(mean, cov, 1500)
        ax.scatter(cloud[:, 0], cloud[:, 1], s=3, color=ORANGE, alpha=0.3)
        ax.plot(*truth, "k+", markersize=14, markeredgewidth=2)
        ax.set_title(title)
        ax.set_xlabel("base: the baseline's pass rate")
    axes[0].set_ylabel("high: what high effort adds")
    plt.tight_layout()
    plt.show()


def pieces_belief(mean, cov, piece_names, piece):
    sd = np.sqrt(np.diag(cov))
    correlation = cov / np.outer(sd, sd)
    cloud = np.random.default_rng(0).multivariate_normal(mean, cov, 1500)
    fig, (left, right) = plt.subplots(
        1, 2, figsize=(11, 4.8), gridspec_kw={"width_ratios": [1, 1.3]}
    )
    left.scatter(cloud[:, 0], cloud[:, piece_names.index(piece)], s=3, color=ORANGE, alpha=0.3)
    left.set_xlabel("base")
    left.set_ylabel(piece)
    left.set_title("Two of the 15 pieces, after all 19 scores")
    image = right.imshow(correlation, cmap="RdBu", vmin=-1, vmax=1)
    right.set_xticks(range(len(piece_names)), piece_names, rotation=90, fontsize=7)
    right.set_yticks(range(len(piece_names)), piece_names, fontsize=7)
    right.set_title("How every pair of pieces trades off")
    fig.colorbar(image, ax=right, shrink=0.8)
    plt.tight_layout()
    plt.show()


def leash_curves(leashes, curves, quirk_size):
    fig, (left, right) = plt.subplots(1, 2, figsize=(11, 3.2))
    for (label, (errors, evidence)), color in zip(curves.items(), (BLUE, GREEN)):
        left.plot(leashes, errors, color=color, marker="o", label=label)
        right.plot(leashes, evidence, color=color, marker="o", label=label)
    for ax in (left, right):
        ax.axvline(quirk_size, color=GRAY, linestyle=":")
        ax.set_xscale("log")
        ax.set_xticks([0.0025, 0.01, 0.04, 0.15], ["0.0025", "0.01", "0.04", "0.15"])
        ax.set_xlabel("leash (dotted line: the true size of the quirks)")
    left.set_ylim(0, None)
    left.set_ylabel("error against the truth")
    left.set_title("What we want: the leash with the least error")
    left.legend()
    right.set_ylim(-30, 2)
    right.set_ylabel("log evidence, relative to its best")
    right.set_title("What we can compute: the evidence")
    plt.tight_layout()
    plt.show()


def estimates_vs_truth(truth, raw, estimates, tried):
    untried = [cell for cell in estimates if cell not in tried]
    plt.figure(figsize=(6.6, 5.2))
    plt.plot([0.35, 0.85], [0.35, 0.85], color=GRAY, linestyle="--", linewidth=1)
    plt.scatter(
        [truth[cell] for cell in tried],
        [raw[cell] for cell in tried],
        color=BLUE,
        s=28,
        label="raw score",
    )
    groups = (
        (tried, ORANGE, "BayesBench estimate, 90% interval"),
        (untried, "white", "never run: predicted from its pieces"),
    )
    for group, face, label in groups:
        means, sds = zip(*[estimates[cell] for cell in group])
        x_true, bars = [truth[cell] for cell in group], 1.645 * np.array(sds)
        style = {"fmt": "o", "color": ORANGE, "markerfacecolor": face, "elinewidth": 1}
        plt.errorbar(x_true, means, yerr=bars, label=label, **style)
    plt.xlabel("true pass rate")
    plt.ylabel("score or estimate")
    plt.legend(loc="upper left", fontsize=8.5)
    plt.title("Everything BayesBench believes, against the truth (dashed: perfect)")
    plt.show()


def setting_effects(answers, true_effect):
    plt.figure(figsize=(8, 2.6))
    for i, (piece, mean, low, high) in enumerate(answers):
        plt.plot([low, high], [i, i], color=ORANGE, linewidth=3)
        plt.plot(mean, i, "o", color=ORANGE)
        plt.plot(true_effect[piece], i, "|", color="black", markersize=16, markeredgewidth=2)
    plt.axvline(0, color=GRAY, linewidth=1)
    plt.yticks(range(len(answers)), [piece for piece, *_ in answers])
    plt.gca().invert_yaxis()
    plt.xlabel("change in pass rate (orange: estimate and 90% interval, black tick: the truth)")
    plt.title("What is each setting worth?")
    plt.show()


def surprises(z):
    plt.figure(figsize=(8, 2.6))
    plt.axhspan(-2, 2, color="#f0efec")
    plt.axhline(0, color=GRAY, linewidth=1)
    plt.plot(range(1, len(z) + 1), z, "o", color=BLUE)
    plt.xlabel(
        "candidate, in the order the optimizer tried it (the first 5 came before the first fit)"
    )
    plt.ylabel("surprise z")
    plt.title("Predict before you look: how surprised was each fit by the next candidates?")
    plt.show()


def scoreboard(labels, results):
    fig, axes = plt.subplots(1, len(labels), figsize=(11, 2.9))
    for ax, label, (raw_value, model_value) in zip(axes, labels, results.T):
        bars = ax.bar(
            ["raw scores", "BayesBench"], [raw_value, model_value], color=[BLUE, ORANGE], width=0.6
        )
        ax.bar_label(bars, fmt="%.3f")
        ax.set_title(label, fontsize=9.5)
        ax.set_ylim(0, max(raw_value, model_value) * 1.18)
        ax.set_yticks([])
        ax.spines["left"].set_visible(False)
    plt.tight_layout()
    plt.show()


name = "/".join


def _board(ax, title, color="black", size=12):
    ax.set_xlim(-0.5, len(COLS) - 0.5)
    ax.set_ylim(len(ROWS) - 0.5, -0.5)
    ax.set_xticks(range(len(COLS)), [f"{e}\n{c}" for e, c in COLS], fontsize=7.5)
    ax.set_yticks(range(len(ROWS)), [f"planner {p}\nmemory {m}" for p, m in ROWS], fontsize=8)
    ax.tick_params(length=0)
    for side in ax.spines.values():
        side.set_visible(False)
    ax.set_title(title, color=color, fontsize=size)
    for row in range(len(ROWS)):
        for col in range(len(COLS)):
            ax.add_patch(
                Rectangle((col - 0.47, row - 0.47), 0.94, 0.94, facecolor="white", edgecolor=SILVER)
            )


def _square(ax, cell, face, edge="white", width=1.5, text="", ink="black"):
    effort, context, planner, memory = cell
    row, col = ROWS.index((planner, memory)), COLS.index((effort, context))
    ax.add_patch(
        Rectangle(
            (col - 0.47, row - 0.47), 0.94, 0.94, facecolor=face, edgecolor=edge, linewidth=width
        )
    )
    if text:
        ax.text(col, row, text, ha="center", va="center", fontsize=9, color=ink, fontweight="bold")
    return row, col


def loop_step(step, before, after, raw, truth):
    fig, (left, middle, right) = plt.subplots(
        1, 3, figsize=(11.5, 3.5), gridspec_kw={"width_ratios": [1, 1.2, 1]}
    )
    ranked = sorted(before, key=before.get, reverse=True)
    for y, cell in enumerate(ranked):
        if cell == step["built_on"]:
            left.axhspan(y - 0.42, y + 0.42, color="#dbe9fa")
        left.plot(raw[cell], y, "o", markersize=8, markerfacecolor="white", markeredgecolor=GRAY)
        left.plot(before[cell], y, "o", markersize=8, color=ORANGE)
    left.set_yticks(range(len(ranked)), [name(cell) for cell in ranked], fontsize=8)
    left.get_yticklabels()[ranked.index(step["built_on"])].set_fontweight("bold")
    left.invert_yaxis()
    left.set_xlim(0.3, 0.9)
    left.set_title("1. Selection: top of the ranking", color=BLUE, fontsize=10)
    left.set_xlabel("orange: our estimate, hollow: raw score", fontsize=9)

    _board(middle, "2. Search: what to try next", GREEN, 10)
    middle.tick_params(axis="x", labelsize=6.5)
    for cell in before:
        _square(middle, cell, SILVER)
    _square(middle, step["built_on"], SILVER, BLUE, 2.5)
    for cell in step["suggested"]:
        _square(middle, cell, GREEN, text="new", ink="white")
    middle.set_xlabel("gray: tried before, blue outline: built on", fontsize=9)

    for y, cell in enumerate(step["suggested"]):
        right.plot([raw[cell], after[cell]], [y, y], color=GRAY, linewidth=1, zorder=1)
        right.plot(raw[cell], y, "o", markersize=8, markerfacecolor="white", markeredgecolor=GRAY)
        right.plot(after[cell], y, "o", markersize=8, color=ORANGE)
        right.plot([truth[cell]] * 2, [y - 0.25, y + 0.25], color="black", linewidth=2.5)
    right.set_yticks(
        range(len(step["suggested"])), [name(cell) for cell in step["suggested"]], fontsize=8
    )
    right.set_ylim(len(step["suggested"]) - 0.5, -0.5)
    right.set_xlim(0.3, 0.9)
    right.set_title("3. Score model: scores, cleaned", color=ORANGE, fontsize=10)
    right.set_xlabel("hollow: raw, orange: estimate, black: truth", fontsize=9)
    plt.tight_layout()
    plt.show()


def piles(shares):
    labels = list(shares)
    good, rest = zip(*shares.values())
    y = np.arange(len(labels))
    plt.figure(figsize=(8, 2.8))
    plt.barh(y - 0.2, good, height=0.38, color=GREEN, label="share of the good pile")
    plt.barh(y + 0.2, rest, height=0.38, color=SILVER, label="share of the rest")
    plt.yticks(y, labels)
    plt.gca().invert_yaxis()
    plt.xlim(0, 1.05)
    plt.legend(loc="upper left", bbox_to_anchor=(1.0, 1.0))
    plt.title("TPE: which options show up more in the good pile?")
    plt.show()


def rolls(names, ranges, rolled, picks):
    plt.figure(figsize=(9, 3.0))
    for y, (mean, low, high) in enumerate(ranges):
        plt.plot([low, high], [y, y], color=SILVER, linewidth=8, solid_capstyle="butt")
        plt.plot(mean, y, "|", color="black", markersize=14, markeredgewidth=2)
    for index, (values, pick) in enumerate(zip(rolled, picks)):
        offsets = np.arange(len(names)) + (index - 1) * 0.2
        plt.plot(
            values,
            offsets,
            "o",
            color=ROLL_COLORS[index],
            markersize=7,
            label=f"roll {index + 1}: try {pick}",
        )
    plt.axvline(0, color=GRAY, linewidth=1)
    plt.yticks(range(len(names)), names)
    plt.gca().invert_yaxis()
    plt.xlim(-0.27, 0.27)
    plt.xlabel(
        "what the setting is worth, in pass rate (gray: our 90% range, black: our best guess)"
    )
    plt.legend(loc="upper left", bbox_to_anchor=(1.0, 1.0))
    plt.title("Thompson: roll the dice inside the belief")
    plt.show()


def order(runs, through_step, best):
    fig, axes = plt.subplots(1, len(runs), figsize=(5.6 * len(runs), 3.2))
    shades = plt.get_cmap("Greens")
    for ax, (title, steps) in zip(axes, runs.items()):
        _board(ax, title)
        for number, step in enumerate(steps[: through_step + 1]):
            for cell in step["suggested"]:
                shade = shades(0.95 - 0.75 * number / through_step)
                _square(
                    ax,
                    cell,
                    shade,
                    text=str(number),
                    ink="white" if number < through_step - 1 else "black",
                )
        row, col = _square(ax, best, "none", "none")
        ax.text(col + 0.3, row - 0.28, "★", ha="center", va="center", fontsize=11, color=ORANGE)
    fig.suptitle(
        "The number is the step when a harness was tried (0 = the baseline, ★ = the true best)",
        x=0.01,
        ha="left",
        fontsize=10,
    )
    plt.tight_layout()
    plt.show()


def race(results, titles):
    names = list(results)
    fig, axes = plt.subplots(1, 2, figsize=(11, 2.9))
    for column, (ax, title) in enumerate(zip(axes, titles)):
        for y, label in enumerate(names):
            values = results[label][:, column]
            mean, error = values.mean(), 2 * values.std(ddof=1) / np.sqrt(len(values))
            color = {"TPE": BLUE, "Thompson": GREEN}.get(label, GRAY)
            ax.errorbar(mean, y, xerr=error, fmt="o", color=color, markersize=8, capsize=4)
            ax.text(mean, y - 0.28, f"{mean:.3f}", ha="center", color=color, fontweight="bold")
        ax.set_yticks(range(len(names)), names)
        ax.set_ylim(len(names) - 0.5, -0.7)
        ax.xaxis.set_major_locator(MultipleLocator(0.01))
        ax.set_xlabel("average over the worlds, with ± 2 standard errors")
        ax.set_title(title, fontsize=10)
    plt.tight_layout()
    plt.show()
