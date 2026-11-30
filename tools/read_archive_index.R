archive_batch <- function(index, cursor, limit = 24L) {
    names_all <- names(index)
    packages <- sort(names_all[grepl("^[A-Za-z][A-Za-z0-9.]*$", names_all)], method = "radix")
    if (!length(packages)) stop("CRAN Archive index contains no package names")
    remaining <- packages[packages > cursor]
    batch <- head(if (length(remaining)) remaining else packages, limit)
    vapply(batch, function(name) {
        files <- basename(rownames(index[[name]]))
        prefix <- paste0(name, "_")
        matches <- startsWith(files, prefix) & endsWith(files, ".tar.gz")
        versions <- substr(files[matches], nchar(prefix) + 1L, nchar(files[matches]) - 7L)
        versions <- unique(versions[grepl("^[0-9]+([.-][0-9]+)*$", versions)])
        if (!length(versions)) stop("No source versions in CRAN archive metadata for ", name)
        latest <- head(versions[order(package_version(versions), decreasing = TRUE)], 2L)
        paste(name, paste(latest, collapse = ","), sep = "\t")
    }, character(1), USE.NAMES = FALSE)
}

if (sys.nframe() == 0L) {
    args <- commandArgs(trailingOnly = TRUE)
    invisible(Sys.setlocale("LC_COLLATE", "C"))
    writeLines(archive_batch(readRDS(args[[1L]]), args[[2L]]))
}
