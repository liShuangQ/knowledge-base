/* 工程设计文档交互：目录、滚动高亮、主题、复制、进度。无外部依赖。 */
(function () {
  "use strict";

  var doc = document.documentElement;
  var STORAGE_KEY = "kb-docs-theme";

  /* ---------- 主题 ---------- */
  function preferredTheme() {
    try {
      var saved = localStorage.getItem(STORAGE_KEY);
      if (saved === "light" || saved === "dark") return saved;
    } catch (e) {}
    return window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }
  function applyTheme(theme) {
    doc.setAttribute("data-theme", theme);
    var btn = document.getElementById("theme-toggle");
    if (btn) {
      btn.textContent = theme === "dark" ? "☀ 浅色" : "☾ 深色";
      btn.setAttribute("aria-label", theme === "dark" ? "切换浅色主题" : "切换深色主题");
    }
  }
  applyTheme(preferredTheme());

  document.addEventListener("DOMContentLoaded", function () {
    applyTheme(preferredTheme());
    var btn = document.getElementById("theme-toggle");
    if (btn) {
      btn.addEventListener("click", function () {
        var next = doc.getAttribute("data-theme") === "dark" ? "light" : "dark";
        applyTheme(next);
        try {
          localStorage.setItem(STORAGE_KEY, next);
        } catch (e) {}
      });
    }

    /* ---------- 自动生成目录 ---------- */
    var main = document.querySelector("main");
    var toc = document.getElementById("toc");
    if (main && toc) {
      var headings = main.querySelectorAll("h2, h3");
      var used = {};
      var items = [];
      headings.forEach(function (h, index) {
        if (h.closest(".step-nav") || h.closest("footer")) return;
        if (!h.id) {
          var base =
            "sec-" +
            (h.textContent || "")
              .trim()
              .toLowerCase()
              .replace(/[^\w\u4e00-\u9fff]+/g, "-")
              .replace(/^-+|-+$/g, "")
              .slice(0, 44);
          if (!base || base === "sec-") base = "sec-" + (index + 1);
          var id = base;
          var n = 2;
          while (document.getElementById(id) || used[id]) {
            id = base + "-" + n++;
          }
          h.id = id;
        }
        used[h.id] = true;
        items.push(h);
      });

      items.forEach(function (h) {
        var li = document.createElement("li");
        li.className = "toc-" + h.tagName.toLowerCase();
        var a = document.createElement("a");
        a.href = "#" + h.id;
        a.textContent = (h.textContent || "").trim().replace(/\s+/g, " ");
        li.appendChild(a);
        toc.appendChild(li);
      });

      /* ---------- 滚动高亮 ---------- */
      var links = Array.prototype.slice.call(toc.querySelectorAll("a"));
      var byId = {};
      links.forEach(function (a) {
        byId[a.getAttribute("href").slice(1)] = a;
      });
      var current = null;
      function setActive(id) {
        if (current === id) return;
        current = id;
        links.forEach(function (a) {
          a.classList.toggle("active", a.getAttribute("href") === "#" + id);
        });
      }
      var observer = new IntersectionObserver(
        function (entries) {
          var visible = entries
            .filter(function (e) {
              return e.isIntersecting;
            })
            .sort(function (a, b) {
              return a.boundingClientRect.top - b.boundingClientRect.top;
            });
          if (visible.length > 0) setActive(visible[0].target.id);
        },
        { rootMargin: "-80px 0px -68% 0px", threshold: [0, 1] }
      );
      items.forEach(function (h) {
        observer.observe(h);
      });
      if (items.length > 0) setActive(items[0].id);
    }

    /* ---------- 阅读进度 ---------- */
    var bar = document.getElementById("progress");
    function updateProgress() {
      if (!bar) return;
      var h = document.documentElement;
      var max = h.scrollHeight - h.clientHeight;
      var pct = max > 0 ? (h.scrollTop / max) * 100 : 0;
      bar.style.width = Math.min(100, Math.max(0, pct)) + "%";
    }
    updateProgress();
    window.addEventListener("scroll", updateProgress, { passive: true });
    window.addEventListener("resize", updateProgress);

    /* ---------- 代码复制 ---------- */
    document.querySelectorAll(".code-block").forEach(function (block) {
      var head = block.querySelector(".code-head");
      var pre = block.querySelector("pre");
      if (!head || !pre) return;
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "copy";
      btn.textContent = "复制";
      btn.addEventListener("click", function () {
        var text = pre.innerText;
        var done = function () {
          btn.textContent = "已复制";
          setTimeout(function () {
            btn.textContent = "复制";
          }, 1600);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done, function () {
            fallback(text, done);
          });
        } else {
          fallback(text, done);
        }
      });
      head.appendChild(btn);
    });

    function fallback(text, done) {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
        done();
      } catch (e) {}
      document.body.removeChild(ta);
    }
  });

  /* ---------- 流程动画播放器（diagram[data-anim]） ----------
     容器内 .node 依次高亮；node 的 data-note 属性写入底部说明条；
     点击任一节点跳到该步；右上按钮暂停/继续；滚出视口自动暂停。
     prefers-reduced-motion 时不自动播放，但仍可点击节点查看说明。 */
  document.addEventListener("DOMContentLoaded", function () {
    var reduce =
      window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    document.querySelectorAll("[data-anim]").forEach(function (host) {
      var selector = host.getAttribute("data-anim-target") || ".node";
      var nodes = Array.prototype.slice.call(host.querySelectorAll(selector));
      if (!nodes.length) return;

      var note = document.createElement("p");
      note.className = "anim-note";
      host.appendChild(note);

      var ctl = document.createElement("button");
      ctl.type = "button";
      ctl.className = "anim-ctl";
      host.appendChild(ctl);

      var idx = 0;
      var timer = null;
      var wantPlay = !reduce;

      function render() {
        nodes.forEach(function (n, i) {
          n.classList.toggle("now", i === idx);
          n.classList.toggle("done", i < idx);
        });
        var cur = nodes[idx];
        var title = "";
        var bold = cur.querySelector("b");
        if (bold) title = bold.textContent || "";
        var text = cur.getAttribute("data-note") || "";
        note.innerHTML = "";
        var b = document.createElement("b");
        b.textContent = "第 " + (idx + 1) + " 步 · " + title;
        var span = document.createElement("span");
        span.textContent = text;
        var step = document.createElement("span");
        step.className = "anim-step";
        step.textContent = idx + 1 + " / " + nodes.length;
        note.appendChild(step);
        note.appendChild(b);
        note.appendChild(span);
      }

      function step() {
        idx = (idx + 1) % nodes.length;
        render();
      }

      function start() {
        if (timer) return;
        timer = setInterval(step, 2000);
        ctl.textContent = "暂停动画";
      }
      function stop() {
        if (timer) clearInterval(timer);
        timer = null;
        ctl.textContent = "播放动画";
      }

      ctl.addEventListener("click", function () {
        wantPlay = !wantPlay;
        wantPlay ? start() : stop();
      });

      nodes.forEach(function (n, i) {
        n.addEventListener("click", function () {
          idx = i;
          render();
        });
      });

      if ("IntersectionObserver" in window) {
        new IntersectionObserver(function (entries) {
          entries.forEach(function (e) {
            if (e.isIntersecting && wantPlay) start();
            else if (!e.isIntersecting) stop();
          });
        }).observe(host);
      }

      render();
      if (wantPlay && !reduce) start();
      if (reduce) stop();
    });
  });
})();
