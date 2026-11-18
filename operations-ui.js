(() => {
  const form = document.getElementById("opsStoreForm");
  if (!form) return;
  const fields = document.getElementById("opsStoreFields");
  const rows = document.getElementById("opsStoreRows");
  const reload = document.getElementById("opsStoreRefresh");
  const formStatus = document.getElementById("opsStoreStatus");
  const listStatus = document.getElementById("opsStoreListStatus");
  const coverageReason = document.getElementById("opsStoreCoverageReason");
  const field = name => form.elements.namedItem(name);
  const workspace = "/api/operations-workspace";
  const platforms = new Map([["douyin", "抖店"], ["kuaishou", "快手小店"], ["wechat", "微信小店"]]);
  let stores = [];
  let loading;

  function setStatus(element, message, error = false) {
    element.textContent = message;
    element.classList.toggle("pending", error);
  }

  async function request(path, options) {
    const response = await fetch(path, options);
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || "本机服务请求失败");
    return result;
  }

  function renderStores() {
    rows.replaceChildren();
    for (const store of stores) {
      const row = document.createElement("div");
      row.className = "ops-record";
      const details = document.createElement("div");
      const name = document.createElement("strong");
      name.textContent = store.name;
      const summary = document.createElement("small");
      summary.textContent = [platforms.get(store.platform) || "未知平台", store.shopId && `本机别名：${store.shopId}`].filter(Boolean).join(" · ");
      const status = document.createElement("small");
      status.textContent = `本机已登记 · ${store.active ? "经营中" : "未标记为经营中"} · 平台未接通`;
      details.append(name, summary, status);
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "btn small";
      edit.textContent = "编辑";
      edit.setAttribute("aria-label", `编辑店铺：${store.name}`);
      edit.addEventListener("click", () => {
        if (fields.disabled) return;
        field("id").value = store.id;
        field("name").value = store.name;
        field("platform").value = store.platform;
        field("shopId").value = store.shopId || "";
        field("active").checked = Boolean(store.active);
        setStatus(formStatus, "正在编辑本机记录");
        field("name").focus();
      });
      row.append(details, edit);
      rows.append(row);
    }
    if (!stores.length) {
      const empty = document.createElement("div");
      empty.className = "ops-empty";
      empty.textContent = "尚未登记店铺";
      rows.append(empty);
    }
  }

  function refresh() {
    if (loading) return loading;
    reload.disabled = true;
    setStatus(listStatus, "正在读取本机店铺…");
    loading = request(workspace).then(result => {
      if (!Array.isArray(result.stores)) throw new Error("本机服务未返回店铺列表");
      stores = [...result.stores].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
      renderStores();
      if (coverageReason) coverageReason.textContent = stores.length
        ? "店铺仅在本机登记；未授权平台，未接入订单数据。"
        : "尚未在本机登记店铺，也未接入平台订单。";
      setStatus(listStatus, "");
      return true;
    }).catch(() => {
      if (coverageReason) coverageReason.textContent = "读取本机登记失败；平台订单仍未接入。";
      setStatus(listStatus, "读取店铺失败，请刷新列表重试。", true);
      return false;
    }).finally(() => {
      reload.disabled = false;
      loading = null;
    });
    return loading;
  }

  form.addEventListener("reset", () => {
    field("id").value = "";
    setStatus(formStatus, "");
  });

  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (fields.disabled) return;
    const store = Object.fromEntries(new FormData(form).entries());
    store.active = field("active").checked;
    fields.disabled = true;
    setStatus(formStatus, "正在保存到本机…");
    try {
      await request(`${workspace}/stores`, {
        method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify(store)
      });
      form.reset();
      if (loading) await loading;
      const updated = await refresh();
      setStatus(formStatus, updated ? "店铺资料已保存到本机" : "资料已保存到本机；列表刷新失败。", !updated);
    } catch (error) {
      setStatus(formStatus, `保存失败：${error.message}`, true);
    } finally {
      fields.disabled = false;
    }
  });

  fields.disabled = false;
  reload.addEventListener("click", refresh);
  window.LiveOperations = {refresh};
  if (currentView === "business") refresh();
})();
