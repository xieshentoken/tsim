"""A trainable geometry-conditioned DeepONet, implemented with NumPy.

The branch encodes parameters and discrete per-region geometric volume functions.
The trunk encodes query coordinates and distances to each region's cell cloud.
Both networks are trained; their latent inner products reconstruct SI fields.
This is a small research backend, not a pretrained or universal CHT solver.
"""
import numpy as np
from scipy.spatial import cKDTree
from common import applicability, base_model, event, layout_for, pack_prediction, parameters, reference


def bounds(sample):
    points = np.concatenate([np.asarray(r["centersM"]).reshape(-1, 3) for r in sample["regions"]])
    low, high = points.min(axis=0), points.max(axis=0)
    size = np.maximum(high - low, max(float(np.max(high - low)), 1e-6) * 1e-6)
    return low, size


def geometry(sample, bins=3):
    low, size = bounds(sample)
    result = [*low, *size]
    box_volume = max(float(np.prod(size)), 1e-24)
    for region in sample["regions"]:
        xyz = np.asarray(region["centersM"]).reshape(-1, 3)
        w = np.asarray(region["volumesM3"])
        norm = np.clip((xyz - low) / size, 0, 1)
        occupancy, _ = np.histogramdd(norm, bins=(bins, bins, bins), range=((0, 1),) * 3, weights=w)
        result += [float(w.sum() / box_volume), *np.average(norm, axis=0, weights=w), *(occupancy / w.sum()).ravel()]
    return np.asarray(result)


def branch(sample, model):
    return np.r_[parameters(sample, model["parameterNames"]), geometry(sample, model["voxelBins"])]


def trunk(sample, region):
    low, size = bounds(sample)
    xyz = np.asarray(region["centersM"]).reshape(-1, 3)
    q = 2 * (xyz - low) / size - 1
    columns = [q, np.sin(np.pi * q), np.cos(np.pi * q)]
    length = max(float(np.linalg.norm(size)), 1e-12)
    columns.append((np.cbrt(region["volumesM3"]) / length)[:, None])
    for other in sample["regions"]:
        cloud = np.asarray(other["centersM"]).reshape(-1, 3)
        distance = cKDTree(cloud).query(xyz, k=1, workers=1)[0] / length
        columns.append(distance[:, None])
    return np.concatenate(columns, axis=1)


def create_net(inputs, hidden, outputs, rng):
    return [rng.normal(0, np.sqrt(2 / (inputs + hidden)), (inputs, hidden)), np.zeros(hidden),
            rng.normal(0, np.sqrt(2 / (hidden + outputs)), (hidden, outputs)), np.zeros(outputs)]


def forward(x, net):
    hidden = np.tanh(x @ net[0] + net[1])
    return hidden @ net[2] + net[3], (x, hidden)


def backward(gradient, net, cache):
    x, hidden = cache
    back = (gradient @ net[2].T) * (1 - hidden * hidden)
    return [x.T @ back, back.sum(axis=0), hidden.T @ gradient, gradient.sum(axis=0)]


def optimize_net(bx, tx, y, row_weight, opts, seed, on_epoch):
    rng = np.random.default_rng(seed)
    hidden = int(opts.get("hiddenWidth", 32))
    latent = int(opts.get("latentWidth", 16))
    epochs = int(opts.get("epochs", 400))
    batch_size = int(opts.get("batchSize", 256))
    rate = float(opts.get("learningRate", 0.003))
    if not (4 <= hidden <= 256 and 2 <= latent <= 128 and 1 <= epochs <= 20000 and 1 <= batch_size <= 65536 and 0 < rate <= 0.1):
        raise ValueError("Invalid neural training budget/architecture.")
    outputs = y.shape[1]
    bn, tn = create_net(bx.shape[1], hidden, latent * outputs, rng), create_net(tx.shape[1], hidden, latent, rng)
    nets = bn + tn
    first, second = [np.zeros_like(p) for p in nets], [np.zeros_like(p) for p in nets]
    step, history = 0, []
    denom = np.sqrt(latent)
    for epoch in range(epochs):
        order = rng.permutation(len(y))
        total, count = 0.0, 0
        for start in range(0, len(y), batch_size):
            at = order[start:start + batch_size]
            b, bc = forward(bx[at], bn)
            t, tc = forward(tx[at], tn)
            b3 = b.reshape(-1, latent, outputs)
            pred = np.sum(b3 * t[:, :, None], axis=1) / denom
            w = row_weight[at, None]
            error = pred - y[at]
            loss = np.sum(w * error ** 2) / (w.sum() * outputs)
            grad = 2 * w * error / (w.sum() * outputs)
            db = (t[:, :, None] * grad[:, None, :] / denom).reshape(len(at), -1)
            dt = np.sum(b3 * grad[:, None, :], axis=2) / denom
            gradients = backward(db, bn, bc) + backward(dt, tn, tc)
            norm = np.sqrt(sum(np.sum(g * g) for g in gradients))
            if not np.isfinite(loss) or not np.isfinite(norm):
                raise ValueError("Neural training diverged; no model was published.")
            clip = min(1, 10 / max(norm, 1e-30))
            step += 1
            for i, (p, g) in enumerate(zip(nets, gradients)):
                g = g * clip
                first[i] = 0.9 * first[i] + 0.1 * g
                second[i] = 0.999 * second[i] + 0.001 * g * g
                p -= rate * (first[i] / (1 - 0.9 ** step)) / (np.sqrt(second[i] / (1 - 0.999 ** step)) + 1e-8)
            total += float(loss) * len(at)
            count += len(at)
        if epoch == 0 or (epoch + 1) % max(1, epochs // 20) == 0:
            history.append({"epoch": epoch + 1, "trainingLoss": total / count})
            on_epoch(epoch + 1, total / count)
    return bn, tn, history, latent


def train(manifest, samples):
    model = base_model(manifest, samples)
    options = manifest.get("options", {})
    bins = int(options.get("voxelBins", 3))
    if not 2 <= bins <= 8:
        raise ValueError("voxelBins must be between 2 and 8.")
    model.update({"architecture": "geometry-conditioned-deeponet-v1", "voxelBins": bins, "networks": [],
                  "limitations": ["Discrete geometry descriptors can lose details smaller than their bins; validation defines the useful design family.",
                                   "Not a pretrained DoMINO/FNO model and not a replacement for CFD verification.",
                                   "A predicted internal field does not establish boundary or conservation consistency."]})
    schema = model["regionSchema"]
    if any([{"name": r["name"], "kind": r["kind"]} for r in s["regions"]] != schema for s in samples):
        raise ValueError("Neural training requires stable region names, kinds and ordering.")
    branches = np.stack([branch(s, model) for s in samples])
    geo = np.stack([geometry(s, bins) for s in samples])
    model["geometryMin"], model["geometryMax"] = geo.min(axis=0).tolist(), geo.max(axis=0).tolist()
    model["geometryMargin"] = float(options.get("geometryMargin", 0.05))
    if not 0 <= model["geometryMargin"] <= 0.25:
        raise ValueError("Geometry OOD margin must be in [0,0.25].")
    maximum = int(options.get("maxCellsPerSample", 4096))
    if not 16 <= maximum <= 1_000_000:
        raise ValueError("maxCellsPerSample must be between 16 and 1000000.")
    rng = np.random.default_rng(int(options.get("seed", 1729)))
    arrays, histories = {}, {}
    for index, region0 in enumerate(samples[0]["regions"]):
        name = region0["name"]
        selected = [f for f in model["fieldNames"] if f == "T" or region0["kind"] == "fluid"]
        if not selected:
            raise ValueError("Every region needs at least one requested field.")
        training_rows = sum(min(s["regions"][index]["cellCount"], maximum) for s in samples)
        estimated_bytes = training_rows * (branches.shape[1] + 32) * 8 * 6
        if estimated_bytes > int(options.get("maxWorkingBytes", 2 * 1024 ** 3)):
            raise ValueError("DeepONet training rows exceed maxWorkingBytes; reduce maxCellsPerSample or use an explicit larger numeric budget.")
        bx, tx, yy, ww = [], [], [], []
        for si, sample in enumerate(samples):
            region = sample["regions"][index]
            n = region["cellCount"]
            at = np.sort(rng.choice(n, min(n, maximum), replace=False))
            target = np.column_stack([(np.asarray(region["fields"][f]["values"]) - reference(sample, region, f, model["reference"]))
                                      .reshape(n, 3 if f == "U" else 1) for f in selected])
            bx.append(np.broadcast_to(branches[si], (len(at), branches.shape[1])))
            tx.append(trunk(sample, region)[at])
            yy.append(target[at])
            weight = np.asarray(region["volumesM3"])[at]
            ww.append(weight / weight.mean())
        bx, tx, y, weights = np.concatenate(bx), np.concatenate(tx), np.concatenate(yy), np.concatenate(ww)
        bm, bs, tm, ts, ym, ys = bx.mean(0), bx.std(0), tx.mean(0), tx.std(0), y.mean(0), y.std(0)
        bs[bs < 1e-12], ts[ts < 1e-12], ys[ys < 1e-10] = 1, 1, 1
        event("neural-region", region=name, rows=len(y), architecture=model["architecture"])
        bn, tn, history, latent = optimize_net((bx - bm) / bs, (tx - tm) / ts, (y - ym) / ys, weights, options,
                                               int(options.get("seed", 1729)) + index,
                                               lambda epoch, loss: event("neural-epoch", region=name, epoch=epoch, trainingLoss=loss))
        prefix = f"region{index}_"
        for key, value in {"branchMean": bm, "branchScale": bs, "trunkMean": tm, "trunkScale": ts,
                           "targetMean": ym, "targetScale": ys}.items():
            arrays[prefix + key] = value
        for ni, net in enumerate((bn, tn)):
            for pi, array in enumerate(net):
                arrays[f"{prefix}network{ni}_{pi}"] = array
        model["networks"].append({"region": name, "fields": selected, "outputs": y.shape[1], "latent": latent, "prefix": prefix})
        histories[name] = history
    model["trainingHistory"] = histories
    return model, arrays


def reasons(sample, model):
    result = applicability(sample, model)
    if result:
        return result
    descriptor = geometry(sample, model["voxelBins"])
    low, high = np.asarray(model["geometryMin"]), np.asarray(model["geometryMax"])
    span = np.maximum(high - low, np.maximum(np.abs(low), np.abs(high)))
    tolerance = np.maximum(span * model["geometryMargin"], 1e-8)
    outside = (descriptor < low - tolerance) | (descriptor > high + tolerance)
    if np.any(outside):
        result.append(f"Geometry descriptor is outside trained coverage ({int(outside.sum())} components); use the standard solver.")
    return result


def infer(sample, model, arrays, sha):
    layout = layout_for(sample, model["fieldNames"])
    temporary_model = {**model, "layout": layout}
    results = {}
    b = branch(sample, model)
    for region, entry in zip(sample["regions"], model["networks"]):
        prefix = entry["prefix"]
        bn, tn = [[arrays[f"{prefix}network{ni}_{pi}"] for pi in range(4)] for ni in range(2)]
        branch_value, _ = forward(((b - arrays[prefix + "branchMean"]) / arrays[prefix + "branchScale"])[None, :], bn)
        coefficients = branch_value.reshape(entry["latent"], entry["outputs"])
        tx = (trunk(sample, region) - arrays[prefix + "trunkMean"]) / arrays[prefix + "trunkScale"]
        values = []
        for start in range(0, len(tx), 32768):
            t, _ = forward(tx[start:start + 32768], tn)
            values.append((t @ coefficients / np.sqrt(entry["latent"])) * arrays[prefix + "targetScale"] + arrays[prefix + "targetMean"])
        values = np.concatenate(values)
        offset = 0
        for field in entry["fields"]:
            width = 3 if field == "U" else 1
            results[(region["name"], field)] = values[:, offset:offset + width].ravel()
            offset += width
    vector = np.concatenate([results[(b["region"], b["field"])] for b in layout])
    return pack_prediction(sample, temporary_model, vector, sha)
