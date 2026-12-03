const priorityValues = { Tinggi: "HIGH", Sedang: "MEDIUM", Rendah: "LOW" };

export async function request(path, method = "GET", body, keepalive = false, accountId) {
    const headers = new Headers();
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (accountId) headers.set("X-Task-Account", accountId);
    const response = await fetch(`/api/tasks${path}`, {
        method,
        cache: "no-store",
        keepalive,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) {
        throw Object.assign(new Error(result.error || "Jadwal belum bisa disimpan."), {
            sessionChanged: response.status === 401 || response.headers.has("x-task-session-changed"),
        });
    }
    return result.data;
}

export function loadAccount(date, accountId) {
    return request(date ? `/atomic?date=${encodeURIComponent(date)}` : "/atomic", "GET", undefined, false, accountId);
}

export function taskFields(task, date) {
    return {
        date,
        plan: task.title,
        typeId: task.categoryId || null,
        priority: priorityValues[task.priority],
        isTwoMinute: task.isTwoMinute,
        habitStacking: task.stacking,
    };
}

export function createIdentityWriter(save, onError) {
    let draft;
    let revision = 0;
    let timer;
    let writing = Promise.resolve();

    function flush() {
        clearTimeout(timer);
        if (draft === undefined) return writing;
        const identity = draft;
        const version = revision;
        draft = undefined;
        writing = writing
            .then(() => save(identity))
            .catch(error => {
                if (revision === version) draft = identity;
                onError(error, identity);
            });
        return writing;
    }

    return {
        write(identity) {
            revision++;
            draft = identity;
            clearTimeout(timer);
            timer = setTimeout(flush, 350);
        },
        flush,
    };
}
