import SoleilCore
import SwiftUI

/// The page switcher under a long list: ‹ 2 / 5 ›. Shows nothing while everything fits on one page.
struct PageBar: View {
    @Binding var page: Int
    let paging: Paging

    var body: some View {
        if paging.isNeeded {
            HStack(spacing: 12) {
                Button { page = paging.page - 1 } label: {
                    Image(systemName: "chevron.left").frame(width: 22, height: 22).contentShape(Rectangle())
                }
                .disabled(!paging.hasPrevious)
                .help("上一页")
                .accessibilityLabel("上一页")

                Text("\(paging.page + 1) / \(paging.pageCount)")
                    .font(.callout.monospacedDigit())
                    .foregroundStyle(SoleilTheme.secondaryText)
                    .accessibilityLabel("第 \(paging.page + 1) 页，共 \(paging.pageCount) 页")

                Button { page = paging.page + 1 } label: {
                    Image(systemName: "chevron.right").frame(width: 22, height: 22).contentShape(Rectangle())
                }
                .disabled(!paging.hasNext)
                .help("下一页")
                .accessibilityLabel("下一页")
            }
            .buttonStyle(.borderless)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity)
        }
    }
}

/// A `List` that shows one page of `items` at a time, with the page bar under it.
struct PagedList<Item, ID: Hashable, Row: View>: View {
    let items: [Item]
    let id: KeyPath<Item, ID>
    var size = Paging.listSize
    @ViewBuilder let row: (Item) -> Row
    @State private var page = 0

    init(_ items: [Item], id: KeyPath<Item, ID>, size: Int = Paging.listSize, @ViewBuilder row: @escaping (Item) -> Row) {
        self.items = items
        self.id = id
        self.size = size
        self.row = row
    }

    private var paging: Paging { Paging(total: items.count, size: size, requested: page) }

    var body: some View {
        VStack(spacing: 0) {
            List(Array(items.page(paging)), id: id) { item in row(item) }
                .id(paging.page)
            PageBar(page: $page, paging: paging)
        }
    }
}

extension PagedList where Item: Identifiable, ID == Item.ID {
    init(_ items: [Item], size: Int = Paging.listSize, @ViewBuilder row: @escaping (Item) -> Row) {
        self.init(items, id: \.id, size: size, row: row)
    }
}
