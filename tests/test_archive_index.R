source("tools/read_archive_index.R")
invisible(Sys.setlocale("LC_COLLATE", "C"))
index <- list(AB = data.frame(size = 1, row.names = "AB/AB_1.0.tar.gz"),
              AA = data.frame(size = 1:3, row.names = paste0("AA/AA_", c("2.1-3", "2.1-11", "2.1-1"), ".tar.gz")))
stopifnot(identical(archive_batch(index, ""), c("AA\t2.1-11,2.1-3", "AB\t1.0")),
          identical(archive_batch(index, "AA"), "AB\t1.0"),
          identical(archive_batch(index, "AB", 1L), "AA\t2.1-11,2.1-3"))
