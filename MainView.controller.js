sap.ui.define([
  'jquery.sap.global',
  "sap/dm/dme/podfoundation/controller/PluginViewController",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageToast",
  "sap/m/Dialog",
  "sap/m/Button",
  "sap/ui/core/HTML",
  "sap/m/MessageBox",
  "sap/m/Image"
], function (jQuery, PluginViewController, JSONModel, MessageToast, Dialog, Button, HTML, MessageBox, Image) {
  "use strict";

  return PluginViewController.extend("sb.custom.plugins.labelverification.controller.MainView", {

    /* =======================
       Lifecycle
       ======================= */
    onInit: function () {
      PluginViewController.prototype.onInit.apply(this, arguments);

      // View model
      const vm = new JSONModel({
        plant: "",
        sfc: "",
        // Scan state
        scan: {
          lastLabel: "",
          match: false,
          state: "None", // None | Success | Error
          message: ""
        },
        // Verification log shown at bottom
        log: [], // [{ time, sfc, serialNumber, passFail, posted, hasImage?, fileId?, fileName? }]
        logEmpty: true
      });
      this.getView().setModel(vm, "view");

      // Camera / pending verification state
      this._pendingVerification = null;
      this._mediaStream = null;
      this._capturedFile = null;
      this._cameraDialog = null;
      this._btnSubmit = null;
      this._btnCapture = null;

      // CSRF token cache (for fetch-based POSTs if required by gateway)
      this._csrfToken = null;

      // Prevent accidental double upload in a single logging cycle
      this._uploadInFlight = false;

      // (Lazy) image preview dialog controls
      this._imgDialog = null;
      this._imgImage = null;

      // Initial POD context load and server log fetch
      this.getView().setBusy(true);
      Promise.resolve()
        .then(() => { this._pullCurrentPodContext(); })
        .then(() => this._loadVerificationLogs())
        .catch((err) => this._showError(err))
        .finally(() => this.getView().setBusy(false));

      // Keep scan status in sync with POD selection changes
      if (typeof this.subscribeToPluginEvent === "function") {
        this.subscribeToPluginEvent("PodSelectionChangeEvent", this._onPodSelectionChange, this);
        this.subscribeToPluginEvent("InputChangeEvent", this._onPodSelectionChange, this);
      }
    },

    onAfterRendering: function () {
      // Config-driven header buttons/title
      const cfg = this.getConfiguration ? this.getConfiguration() : {};
      const view = this.getView();
      view.byId("backButton").setVisible(cfg.backButtonVisible);
      view.byId("closeButton").setVisible(cfg.closeButtonVisible);
      view.byId("scanForm").setVisible(cfg.scanFormVisible);
      view.byId("headerTitle").setText(cfg.title || "labelverification");

      // Ensure SFC is fresh after rendering (no need to reload logs here)
      this.getView().setBusy(true);
      Promise.resolve()
        .then(() => { this._pullCurrentPodContext(); })
        .catch((err) => this._showError(err))
        .finally(() => this.getView().setBusy(false));

      // Load logs once
      this._loadVerificationLogs();
    },

    onExit: function () {
      // Destroy dialog to avoid memory leaks
      try {
        if (this._cameraDialog) {
          this._cameraDialog.destroy();
          this._cameraDialog = null;
        }
        if (this._imgDialog) {
          this._imgDialog.destroy();
          this._imgDialog = null;
          this._imgImage = null;
        }
      } catch (e) { /* ignore */ }
      PluginViewController.prototype.onExit.apply(this, arguments);
    },

    /* =======================
       UI events
       ======================= */
    onBack: function () { this.navBack && this.navBack(); },
    onClose: function () { this.closePlugin && this.closePlugin(); },

    /**
     * Compare scanned label vs current SFC, honoring optional case-insensitive config.
     * Enable by adding "scanCaseInsensitive": true in plugin configuration.
     */
    _compareLabels: function (a, b) {
      const cfg = this.getConfiguration ? this.getConfiguration() : {};
      const insensitive = !!cfg.scanCaseInsensitive; // default false = exact match
      const sa = (a || "").trim();
      const sb = (b || "").trim();
      return insensitive ? sa.toUpperCase() === sb.toUpperCase() : sa === sb;
    },

    /**
     * Handler: validate scanned label vs current SFC and LOG to backend.
     * Fired by SearchField 'search' (Enter key or search icon).
     */
    onScanSearch: async function (oEvent) {
      const vm = this.getView().getModel("view");
      // Refresh SFC from POD selection before comparing
      const ctx = this._pullCurrentPodContext();
      const currentSfc = (ctx.sfc || vm.getProperty("/sfc") || "").trim();

      // 'query' holds the typed/scanned string in SearchField
      const raw = (oEvent.getParameter("query") || oEvent.getSource().getValue() || "").trim();

      const match = this._compareLabels(raw, currentSfc);
      vm.setProperty("/scan/lastLabel", raw);
      vm.setProperty("/scan/match", match);
      vm.setProperty("/scan/state", match ? "Success" : "Error");
      vm.setProperty("/scan/message",
        match
          ? "Label matches the current SFC."
          : `Mismatch: scanned "${raw}" but current SFC is "${currentSfc}".`
      );

      // Toast for immediate feedback
      sap.m.MessageToast.show(match ? "SFC match ✓" : "SFC mismatch ✗");

      // Do NOT post immediately. Store pending verification and capture photo first.
      try {
        const { plant, sfc } = this._pullCurrentPodContext();
        if (!plant || !sfc) {
          this._showError("Cannot verify: missing Plant or SFC in POD context.");
          return;
        }
        this._pendingVerification = {
          plant,
          sfc,
          group: { dcGroup: "SERIAL_NO_VARIFICATION", version: "1" },
          scannedValue: raw,
          result: match ? "PASS" : "FAIL",
          postingDateTime: new Date().toISOString()
        };
        await this._openCameraDialog();
      } catch (e) {
        this._showError(e && e.message ? e.message : e);
      }
    },

    /** Clear the scan status and field */
    onScanClear: function () {
      const vm = this.getView().getModel("view");
      vm.setProperty("/scan", { lastLabel: "", match: false, state: "None", message: "" });
      const field = this.getView().byId("scanField");
      if (field) { field.setValue(""); field.focus(); }
      // (Optional) also clear any pending verification
      // this._pendingVerification = null;
    },

    /* =======================
       POD selection event handler
       ======================= */
    _onPodSelectionChange: function () {
      this.getView().setBusy(true);
      Promise.resolve()
        .then(() => { this._pullCurrentPodContext(); })
        .then(() => {
          const vm = this.getView().getModel("view");
          const last = (vm.getProperty("/scan/lastLabel") || "").trim();
          const sfc = (vm.getProperty("/sfc") || "").trim();
          if (last) {
            const match = this._compareLabels(last, sfc);
            vm.setProperty("/scan/match", match);
            vm.setProperty("/scan/state", match ? "Success" : "Error");
            vm.setProperty("/scan/message",
              match ? "Label matches the current SFC." : `Mismatch: scanned "${last}" but current SFC is "${sfc}".`
            );
          } else {
            vm.setProperty("/scan/state", "None");
            vm.setProperty("/scan/message", "");
          }
        })
        .then(() => this._loadVerificationLogs())
        .catch((err) => this._showError(err))
        .finally(() => this.getView().setBusy(false));
    },

    /**
     * Pulls the current POD context and updates the "view" model.
     */
    _pullCurrentPodContext: function (opts) {
      const vm = this.getView().getModel("view");
      const overrides = opts || {};
      let plant = "", sfc = "", materialFromPod = "";
      try {
        plant = this.getPodController().getUserPlant() || "";
        const selections = this.getPodController().getPodSelectionModel().getSelections() || [];
        if (Array.isArray(selections) && selections.length > 0) {
          const first = selections[0];
          sfc = first?.sfc || first?.sfcData?.sfc || "";
          materialFromPod = first?.sfcData?.material || first?.material || "";
        }
      } catch (e) { /* ignore */ }

      if (typeof overrides.sfc === "string" && overrides.sfc.trim() !== "") {
        sfc = overrides.sfc.trim();
      }
      if (typeof overrides.material === "string" && overrides.material.trim() !== "") {
        materialFromPod = overrides.material.trim();
      }

      vm.setProperty("/plant", plant);
      vm.setProperty("/sfc", sfc);
      vm.setProperty("/material", materialFromPod);
      return { plant, sfc, materialFromPod };
    },

    /* =======================
       Backend logging
       ======================= */
    _buildVerificationRecord: function (serial, passFail, plant, sfc, capturedFile) {
      const payload = {
        group: { dcGroup: "SERIAL_NO_VARIFICATION", version: "1" },
        parameterValues: [
          { name: "SERIALNUMBER", value: serial || "" },
          { name: "PASS_FAIL", value: passFail }
        ],
        plant: plant || "",
        sfc: sfc || "",
        postingDateTime: new Date().toISOString()
      };
      // Keep the existing inline file behavior (legacy single-call)
      if (capturedFile && capturedFile.fileContent) {
        payload.parameterValues.push({
          name: "LABEL_IMAGE",
          value: "",
          comment: "Captured at verification",
          files: [capturedFile]
        });
      }
      return payload;
    },

    _logVerification: async function (serial, passFail, plant, sfc, postingDateTime, capturedFile) {
      const vm = this.getView().getModel("view");

      if (!plant || !sfc) {
        this._showError("Cannot log verification: missing Plant or SFC in POD context.");
        this._appendLocalLog({ time: (postingDateTime || new Date().toISOString()), sfc, serialNumber: serial, passFail, posted: false });
        throw new Error("Missing Plant or SFC");
      }

      const payload = this._buildVerificationRecord(serial, passFail, plant, sfc, capturedFile);
      if (postingDateTime) {
        payload.postingDateTime = postingDateTime;
      }

      const base = this.getPublicApiRestDataSourceUri();
      const url = `${base}/datacollection/v1/standalone/log`;

      this.getView().setBusy(true);
      try {
        // POST the measurement log
        const resp = await this._post(url, payload);

        // Local log row
        this._appendLocalLog({
          time: payload.postingDateTime,
          sfc,
          serialNumber: serial,
          passFail,
          posted: true
        });

        // Two-step upload (non-blocking for log success)
        try {
          await this._afterLogSuccess_UploadLabelImage(resp, capturedFile);
        } catch (uploadErr) {
          this._showError(`File upload step failed: ${uploadErr}`);
        }
        return resp;
      } catch (e) {
        this._appendLocalLog({
          time: payload.postingDateTime,
          sfc,
          serialNumber: serial,
          passFail,
          posted: false
        });
        this._showError(`Failed to log verification: ${e}`);
        throw e;
      } finally {
        this.getView().setBusy(false);
      }
    },

    _appendLocalLog: function (entry) {
      const vm = this.getView().getModel("view");
      const log = vm.getProperty("/log") || [];
      log.unshift(entry);
      if (log.length > 100) { log.pop(); }
      vm.setProperty("/log", log);
      vm.setProperty("/logEmpty", log.length === 0);
    },

    /* =======================
       Camera capture flow
       ======================= */
    _openCameraDialog: function () {
      return new Promise((resolve) => {
        const that = this;
        if (this._cameraDialog) {
          this._resetCameraUi();
          this._cameraDialog.open();
          resolve();
          return;
        }

        const oHtml = new HTML({
          content:
            `<div style="display:flex; flex-direction:column; gap:8px; width:100%;">
               <video id="lvVideo" autoplay playsinline style="width:100%; max-height:320px; background:#000;"></video>
               <canvas id="lvCanvas" style="display:none;"></canvas>
               <img id="lvPreview" style="display:none; width:100%; max-height:320px; object-fit:contain;" />
             </div>`
        });

        const btnCapture = new Button({
          text: "Capture",
          type: "Transparent",
          press: function () { that._capturePhoto(); }
        });

        const btnSubmit = new Button({
          text: "Submit",
          type: "Emphasized",
          enabled: false,
          press: function () { that._submitWithPhoto(); }
        });

        const btnCancel = new Button({
          text: "Cancel",
          press: function () {
            that._stopCamera();
            that._cameraDialog.close();
            that._pendingVerification = null;
            that._capturedFile = null;
            resolve();
          }
        });

        this._btnCapture = btnCapture;
        this._btnSubmit = btnSubmit;

        this._cameraDialog = new Dialog({
          title: "Capture label photo",
          contentWidth: "520px",
          content: [oHtml],
          buttons: [btnCapture, btnSubmit, btnCancel],
          afterOpen: function () {
            that._resetCameraUi();
            that._startCamera();
            resolve();
          },
          afterClose: function () {
            that._stopCamera();
          }
        });

        this.getView().addDependent(this._cameraDialog);
        this._cameraDialog.open();
      });
    },

    _resetCameraUi: function () {
      const video = document.getElementById("lvVideo");
      const preview = document.getElementById("lvPreview");
      if (video) { video.style.display = "block"; }
      if (preview) { preview.style.display = "none"; preview.src = ""; }
      if (this._btnSubmit) { this._btnSubmit.setEnabled(false); }
      if (this._btnCapture) { this._btnCapture.setEnabled(true); }
    },

    _startCamera: async function () {
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          MessageBox.error("Camera is not supported on this device/browser.");
          return;
        }
        const constraints = { video: { facingMode: { ideal: "environment" } }, audio: false };
        this._mediaStream = await navigator.mediaDevices.getUserMedia(constraints);
        const video = document.getElementById("lvVideo");
        if (video) {
          video.srcObject = this._mediaStream;
          await video.play();
        }
      } catch (e) {
        MessageBox.error("Unable to access camera. Please check permissions.\n" + (e.message || e));
      }
    },

    _stopCamera: function () {
      try {
        if (this._mediaStream) {
          this._mediaStream.getTracks().forEach((t) => t.stop());
          this._mediaStream = null;
        }
      } catch (e) { /* ignore */ }
    },

    _capturePhoto: function () {
      const video = document.getElementById("lvVideo");
      const canvas = document.getElementById("lvCanvas");
      const preview = document.getElementById("lvPreview");
      if (!video || !canvas) {
        MessageToast.show("Camera not ready.");
        return;
      }
      const width = video.videoWidth || 640;
      const height = video.videoHeight || 480;
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(video, 0, 0, width, height);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
      const base64 = (dataUrl.split(",")[1] || "");
      const safeTs = new Date().toISOString().replace(/[^\dA-Za-z]/g, "-");
      const fileName = `label_${safeTs}.jpg`;
      this._capturedFile = {
        fileContent: base64,
        fileId: "",
        fileMediaType: "image/jpeg",
        fileName: fileName
      };
      if (preview) {
        preview.src = dataUrl;
        preview.style.display = "block";
      }
      if (video) {
        video.style.display = "none";
      }
      if (this._btnSubmit) { this._btnSubmit.setEnabled(true); }
      MessageToast.show("Photo captured. Click Submit to post.");
    },

    _submitWithPhoto: async function () {
      if (!this._pendingVerification) {
        MessageToast.show("Nothing to submit.");
        return;
      }
      if (!this._capturedFile || !this._capturedFile.fileContent) {
        MessageToast.show("Please capture a photo first.");
        return;
      }
      const pv = this._pendingVerification;
      try {
        await this._logVerification(
          pv.scannedValue,
          pv.result,
          pv.plant,
          pv.sfc,
          pv.postingDateTime,
          this._capturedFile
        );
        MessageToast.show("Verification posted.");
        this._stopCamera();
        this._cameraDialog.close();
        this._pendingVerification = null;
        this._capturedFile = null;
        await this._loadVerificationLogs();
      } catch (e) {
        // _logVerification already shows error
      }
    },

    /* =======================
       Attachment preview (clickable Result)
       ======================= */
    onOpenAttachment: function (oEvent) {
      const ctx = oEvent.getSource().getBindingContext("view");
      if (!ctx) return;
      const fileId = ctx.getProperty("fileId");
      const fileName = ctx.getProperty("fileName") || "Label Photo";
      if (!fileId) return;

      const base = this.getPublicApiRestDataSourceUri();
      // Use your provided endpoint to stream the image
      const url = `${base}/datacollection/v1/downloadLoggedAttachments?fileId=${encodeURIComponent(fileId)}`;

      // Lazy-create a reusable dialog
      if (!this._imgDialog) {
        this._imgImage = new Image({
          src: "",
          width: "100%",
          densityAware: false
        });
        this._imgDialog = new Dialog({
          title: "Label Photo",
          contentWidth: "40rem",
          resizable: true,
          draggable: true,
          content: [this._imgImage],
          buttons: [
            new Button({
              text: "Open in new tab",
              type: "Transparent",
              press: () => window.open(url, "_blank")
            }),
            new Button({
              text: "Close",
              press: () => this._imgDialog.close()
            })
          ]
        });
        this.getView().addDependent(this._imgDialog);
      }

      // Set image src with a cache-buster and open dialog
      this._imgImage.setSrc(url + "&_ts=" + Date.now());
      this._imgDialog.setTitle(fileName);
      this._imgDialog.open();
    },

    /* =======================
       Verification logs loader (GET /nonwip/measurements)
       ======================= */

    _truncateToMinute(iso) {
      // (Retained for compatibility; not used by the new parser)
      if (!iso) return "";
      const d = new Date(iso);
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, "0");
      const day = String(d.getDate()).padStart(2, "0");
      const hh = String(d.getHours()).padStart(2, "0");
      const mm = String(d.getMinutes()).padStart(2, "0");
      return `${y}-${m}-${day} ${hh}:${mm}`;
    },

    // Groups by exact timestamp and flags LABEL_IMAGE attachments
    _parseVerificationMeasurements(resp) {
      const result = [];
      const pages = (resp && resp.content) || [];
      const buckets = {}; // isoTs -> { time, sfc, serialNumber, passFail, posted, hasImage, fileId, fileName }

      const toDisplayTs = (iso) => {
        if (!iso) return "";
        const d = new Date(iso);
        const pad = (n) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
             + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
      };

      for (const page of pages) {
        const data = page.data || [];
        for (const entry of data) {
          const p = entry.parameter || {};
          if (p.measureGroup !== "SERIAL_NO_VARIFICATION") continue;

          // Use the exact server timestamp as the event key
          const isoTs = p.dateCreated ? new Date(p.dateCreated).toISOString() : "";
          if (!buckets[isoTs]) {
            buckets[isoTs] = {
              time: toDisplayTs(isoTs),
              sfc: entry.sfc || "",
              serialNumber: "",
              passFail: "",
              posted: true,
              hasImage: false,
              fileId: "",
              fileName: ""
            };
          }

          switch (p.measureName) {
            case "SERIALNUMBER":
              buckets[isoTs].serialNumber = p.actual || p.actualNumber || "";
              break;
            case "PASS_FAIL":
              buckets[isoTs].passFail = (p.actual || p.measureStatus || "").toUpperCase();
              break;
            case "LABEL_IMAGE": {
              const att = p.attachment || {};
              if (att.fileId) {
                buckets[isoTs].hasImage = true;
                buckets[isoTs].fileId = att.fileId;
                buckets[isoTs].fileName = att.fileName || "";
              }
              break;
            }
            default:
              break;
          }
        }
      }

      for (const key of Object.keys(buckets)) {
        const b = buckets[key];
        result.push({
          time: b.time,
          sfc: b.sfc || "",
          serialNumber: b.serialNumber || "",
          passFail: b.passFail === "PASS" ? "PASS" : "FAIL",
          posted: true,
          hasImage: b.hasImage,
          fileId: b.fileId,
          fileName: b.fileName
        });
      }

      // Sort newest first
      result.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
      return result;
    },

    async _loadVerificationLogs() {
      const vm = this.getView().getModel("view");
      const { plant, sfc } = this._pullCurrentPodContext();
      if (!plant || !sfc) {
        vm.setProperty("/log", []);
        vm.setProperty("/logEmpty", true);
        return;
      }
      const base = this.getPublicApiRestDataSourceUri();
      const url = `${base}/datacollection/v1/nonwip/measurements`;
      const params = { plant, sfc, size: 200, page: 0 };

      this.getView().setBusy(true);
      try {
        const resp = await this._get(url, params);
        const parsed = this._parseVerificationMeasurements(resp);
        vm.setProperty("/log", parsed);
        vm.setProperty("/logEmpty", parsed.length === 0);
      } catch (e) {
        this._showError(`Failed to load verification log: ${e}`);
      } finally {
        this.getView().setBusy(false);
      }
    },

    /* =======================
       REST wrappers
       ======================= */
    async _get(url, oParameters) {
      return new Promise((resolve, reject) => {
        this.ajaxGetRequest(
          url,
          oParameters,
          (oResponseData) => resolve(oResponseData),
          (oError, sHttpErrorMessage) => reject(sHttpErrorMessage || oError)
        );
      });
    },

    async _post(url, payload) {
      return new Promise((resolve, reject) => {
        this.ajaxPostRequest(
          url,
          payload,
          (oResponseData) => resolve(oResponseData),
          (oError, sHttpErrorMessage) => reject(sHttpErrorMessage || oError)
        );
      });
    },

    /**
     * Multipart/form-data POST using fetch with optional CSRF & retry.
     * (Avoid setting Content-Type manually; browser adds boundary.)
     */
    async _postMultipart(url, formData) {
      const tryPost = async () => {
        const headers = { "X-Requested-With": "XMLHttpRequest" };
        const token = await this._ensureCsrfToken().catch(() => null);
        if (token) headers["X-CSRF-Token"] = token;

        const res = await fetch(url, {
          method: "POST",
          body: formData,
          credentials: "include",
          headers
        });
        return res;
      };

      // First attempt
      let res = await tryPost();
      // If CSRF/session issue, invalidate and retry once
      if (res.status === 403 || res.status === 401) {
        this._invalidateCsrfToken();
        res = await tryPost();
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(text || `Upload failed with status ${res.status}`);
      }
      const ct = res.headers.get("content-type") || "";
      return ct.includes("application/json") ? res.json() : null;
    },

    // Acquire CSRF token (if gateway issues one) via a safe GET
    async _ensureCsrfToken() {
      if (this._csrfToken) return this._csrfToken;
      const { plant, sfc } = this._pullCurrentPodContext();
      const base = this.getPublicApiRestDataSourceUri();
      const url = `${base}/datacollection/v1/nonwip/measurements?plant=${encodeURIComponent(plant || "")}&sfc=${encodeURIComponent(sfc || "")}&size=1&page=0`;
      const res = await fetch(url, {
        method: "GET",
        credentials: "include",
        headers: { "X-CSRF-Token": "Fetch" }
      });
      const token = res.headers.get("X-CSRF-Token");
      if (token) {
        this._csrfToken = token;
      }
      return this._csrfToken || null;
    },

    _invalidateCsrfToken() {
      this._csrfToken = null;
    },

    /* =======================
       Error handling
       ======================= */
    _showError(msg) {
      this.showErrorMessage(msg, true, true);
    },

    /* =======================
       Two-step upload helpers
       ======================= */
    async _afterLogSuccess_UploadLabelImage(resp, capturedFile) {
      // Reentrancy guard (avoid parallel or duplicate invocation)
      if (this._uploadInFlight) { return; }
      this._uploadInFlight = true;
      try {
        if (!resp || !Array.isArray(resp.parameters)) return;
        const labelParam = resp.parameters.find(p => p && p.parameterName === "LABEL_IMAGE");
        if (!labelParam || !labelParam.id) return;
        if (!capturedFile || !capturedFile.fileContent) return;

        const base = this.getPublicApiRestDataSourceUri();
        const url = `${base}/datacollection/v1/nonwip/uploadFile`;

        // Build FormData with TWO parts: metadata (as STRING) + ONE file (binary)
        const fd = new FormData();
        fd.append("metadata", JSON.stringify({ parameterMeasureId: labelParam.id }));
        const mime = (capturedFile.fileMediaType || "image/jpeg").toLowerCase();
        const blob = this._base64ToBlob(capturedFile.fileContent, mime);
        if (!blob || !blob.size) {
          throw new Error("Captured image blob is empty (base64 missing or invalid).");
        }
        const nowTs = new Date().toISOString().replace(/[^\dA-Za-z]/g, "-");
        const orig = capturedFile.fileName || "label.jpg";
        const dot = orig.lastIndexOf(".");
        const stem = dot > -1 ? orig.substring(0, dot) : orig;
        const extFromMime = mime === "image/png" ? "png" : "jpg";
        const ext = dot > -1 ? orig.substring(dot + 1) : extFromMime;
        const uniqueName = `${stem}-${nowTs}.${ext}`;
        fd.append("file", blob, uniqueName);

        await this._postMultipart(url, fd);
        sap.m.MessageToast.show("Label image uploaded to measurement.");
      } finally {
        // Always release the in-flight guard
        this._uploadInFlight = false;
      }
    },

    _base64ToBlob(base64, mimeType) {
      const byteChars = atob(base64);
      const byteArrays = [];
      const sliceSize = 1024;
      for (let offset = 0; offset < byteChars.length; offset += sliceSize) {
        const slice = byteChars.slice(offset, offset + sliceSize);
        const byteNumbers = new Array(slice.length);
        for (let i = 0; i < slice.length; i++) {
          byteNumbers[i] = slice.charCodeAt(i);
        }
        byteArrays.push(new Uint8Array(byteNumbers));
      }
      return new Blob(byteArrays, { type: mimeType || "application/octet-stream" });
    },

    // (Optional) Dev helper: log FormData parts (names, sizes, filename)
    _debugFormData(fd) {
      for (const [name, value] of fd.entries()) {
        if (value instanceof Blob) {
          // eslint-disable-next-line no-console
          console.log(`[fd] ${name}: Blob type=${value.type} size=${value.size}`, 'name' in value ? `filename=${value.name}` : '');
        } else {
          // eslint-disable-next-line no-console
          console.log(`[fd] ${name}: ${String(value)}`);
        }
      }
    }
  });
});