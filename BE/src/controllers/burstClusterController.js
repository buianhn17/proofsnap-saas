const albumModel = require("../models/albumModel");
const sceneModel = require("../models/sceneModel");
const burstClusterModel = require("../models/burstClusterModel");

const MAX_CLUSTERS_PER_REQUEST = 500;

function badRequest(message, code = "INVALID_BURST_CLUSTER") {
  const error = new Error(message);
  error.statusCode = 400;
  error.code = code;
  return error;
}

async function create(req, res, next) {
  try {
    const album = await albumModel.findByIdForPhotographer(
      req.params.albumId,
      req.photographer.photographerId
    );
    if (!album) {
      return res.status(404).json({ error: "ALBUM_NOT_FOUND", message: "Không tìm thấy album" });
    }

    const { clusters } = req.body || {};
    if (!Array.isArray(clusters) || clusters.length === 0 || clusters.length > MAX_CLUSTERS_PER_REQUEST) {
      throw badRequest(`clusters phải là mảng có từ 1 đến ${MAX_CLUSTERS_PER_REQUEST} phần tử`);
    }

    const keys = new Set();
    for (const [index, entry] of clusters.entries()) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw badRequest(`clusters[${index}] phải là một đối tượng`);
      }
      if (entry.cull_key === undefined) continue;
      if (typeof entry.cull_key !== "string" || !/^[a-f0-9]{64}:[0-9]+$/.test(entry.cull_key) ||
          entry.cull_key.length > 80 || keys.has(entry.cull_key)) {
        throw badRequest(`cull_key của clusters[${index}] không hợp lệ hoặc bị trùng`);
      }
      keys.add(entry.cull_key);
    }

    const normalized = [];
    const verifiedScenes = new Set();
    for (const [index, cluster] of clusters.entries()) {
      const sceneId = cluster.scene_id ?? null;
      if (sceneId !== null && !verifiedScenes.has(sceneId)) {
        if (typeof sceneId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sceneId)) {
          throw badRequest(`clusters[${index}].scene_id không hợp lệ`);
        }
        const scene = await sceneModel.findByIdAndAlbum(sceneId, album.id);
        if (!scene) {
          throw badRequest(`clusters[${index}].scene_id không thuộc album này`);
        }
        verifiedScenes.add(sceneId);
      }
      normalized.push({ sceneId, cullKey: cluster.cull_key ? `${album.id}:${cluster.cull_key}` : null });
    }

    const created = await burstClusterModel.createBurstClusters(normalized);
    res.status(201).json({ clusters: created });
  } catch (error) {
    next(error);
  }
}

module.exports = { create };
